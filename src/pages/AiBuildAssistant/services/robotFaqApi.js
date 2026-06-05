import { fetchRobotKnowledgePage } from './qiyuApi';

const ROBOT_FAQ_CACHE_KEY = 'ai-build-robot-faq-snapshot-v1';
const ROBOT_FAQ_CACHE_TTL_MS = 30 * 60 * 1000;

function readCachedSnapshot(cacheTtlMs = ROBOT_FAQ_CACHE_TTL_MS) {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(ROBOT_FAQ_CACHE_KEY);
    if (!raw) return null;
    const cache = JSON.parse(raw);
    if (!cache?.snapshot || Date.now() - Number(cache.createdAt || 0) > cacheTtlMs) return null;
    return { ...cache.snapshot, fromCache: true };
  } catch (_error) {
    return null;
  }
}

function writeCachedSnapshot(snapshot) {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(ROBOT_FAQ_CACHE_KEY, JSON.stringify({ createdAt: Date.now(), snapshot }));
  } catch (_error) {
    // 缓存失败不影响接口主流程。
  }
}

function parseJsonValue(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch (_error) {
    return {};
  }
}

function normalizeRobotFaqRecord(record = {}) {
  const channelAnswer = Array.isArray(record.channelAnswers)
    ? record.channelAnswers.find((item) => item?.answer)?.answer
    : '';
  return {
    ...record,
    id: record.id || record.faqId || record.questionId || record.pointId || '',
    question: String(record.question || record.standardQuestion || record.questionName || '').trim(),
    answer: String(record.answer || record.standardAnswer || record.defaultAnswer || channelAnswer || '').trim(),
    innerAnswer: String(record.innerAnswer || '').trim(),
    robotId: record.robotId || record.botId || record.robot_id || '',
    robotName: record.robotName || record.botName || '',
    type: record.type,
    enabled: record.enabled,
  };
}

function unwrapRobotKnowledgePayload(response = {}) {
  const messagePayload = parseJsonValue(response.message);
  const dataPayload = parseJsonValue(response.data);
  const payload = Array.isArray(response.data)
    ? { data: response.data }
    : messagePayload.data || messagePayload.total !== undefined
      ? messagePayload
      : dataPayload.data || dataPayload.total !== undefined
        ? dataPayload
        : response;
  const list = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.list)
      ? payload.list
      : Array.isArray(payload?.contents)
        ? payload.contents
        : [];
  return {
    total: Number(payload?.total || list.length || 0),
    isEnd: Number(payload?.isEnd ?? 1),
    data: list.map(normalizeRobotFaqRecord),
  };
}

export async function fetchRobotFaqSnapshot(options = {}) {
  const { pageSize = 1000, maxPages = 1, cacheTtlMs = ROBOT_FAQ_CACHE_TTL_MS } = options;
  const cachedSnapshot = readCachedSnapshot(cacheTtlMs);
  if (cachedSnapshot) return cachedSnapshot;

  let mid = 0;
  let total = 0;
  const records = [];

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    let payload;
    try {
      const response = await fetchRobotKnowledgePage(mid, pageSize);
      payload = unwrapRobotKnowledgePayload(response);
    } catch (error) {
      if (records.length) {
        const partialSnapshot = {
          total: total || records.length,
          loaded: records.length,
          records,
          partial: true,
          warning: error.message,
        };
        writeCachedSnapshot(partialSnapshot);
        return partialSnapshot;
      }
      const staleSnapshot = readCachedSnapshot(Number.MAX_SAFE_INTEGER);
      if (staleSnapshot) return { ...staleSnapshot, stale: true, warning: error.message };
      throw error;
    }
    total = Math.max(total, payload.total);
    records.push(...payload.data);

    if (payload.isEnd === 1 || payload.data.length === 0) break;
    const nextMid = Math.max(...payload.data.map((item) => Number(item.id || 0)).filter((item) => item > 0));
    if (!nextMid || nextMid <= mid) break;
    mid = nextMid;
  }

  const snapshot = {
    total: total || records.length,
    loaded: records.length,
    records,
  };
  writeCachedSnapshot(snapshot);
  return snapshot;
}
