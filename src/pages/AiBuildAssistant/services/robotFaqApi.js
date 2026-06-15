import { fetchRobotKnowledgePage, postQiyuOpenApi } from './qiyuApi';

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
  const robotId = record.robotId || record.botId || record.robot_id || record.robotID || '';
  const robotName = record.robotName || record.botName || record.robot || record.robotTitle || '';
  const categoryId =
    record.categoryId ||
    record.cateId ||
    record.classifyId ||
    record.groupId ||
    record.catalogId ||
    record.knowledgeCategoryId ||
    '';
  const categoryName =
    record.categoryName ||
    record.categoryFullName ||
    record.categoryPath ||
    record.cateName ||
    record.cateFullName ||
    record.classifyName ||
    record.classifyFullName ||
    record.groupName ||
    record.groupPath ||
    record.catalogName ||
    record.catalogPath ||
    record.knowledgeCategoryName ||
    record.knowledgeCategoryPath ||
    record.category ||
    '';
  return {
    ...record,
    id: record.id || record.faqId || record.questionId || record.pointId || '',
    question: String(record.question || record.standardQuestion || record.questionName || '').trim(),
    answer: String(record.answer || record.standardAnswer || record.defaultAnswer || channelAnswer || '').trim(),
    innerAnswer: String(record.innerAnswer || '').trim(),
    robotId: String(robotId || '').trim(),
    robotName: String(robotName || '').trim(),
    categoryId: String(categoryId || '').trim(),
    categoryName: String(categoryName || '').trim(),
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

function normalizeOptionRecord(record = {}, idKeys = [], nameKeys = []) {
  const id = idKeys.map((key) => record?.[key]).find((value) => value !== undefined && value !== null && value !== '');
  const name = nameKeys
    .map((key) => record?.[key])
    .find((value) => value !== undefined && value !== null && String(value).trim());
  if (!id && !name) return null;
  return {
    value: String(id || name).trim(),
    label: String(name || id).trim(),
  };
}

function uniqueOptions(options = []) {
  const optionMap = new Map();
  options.forEach((item) => {
    if (!item?.value || optionMap.has(item.value)) return;
    optionMap.set(item.value, item);
  });
  return Array.from(optionMap.values());
}

function unwrapListResponse(response = {}) {
  const messagePayload = parseJsonValue(response.message);
  const dataPayload = parseJsonValue(response.data);
  const payload = Array.isArray(response.data)
    ? { list: response.data }
    : Array.isArray(messagePayload?.data) || Array.isArray(messagePayload?.list)
      ? messagePayload
      : Array.isArray(dataPayload?.data) || Array.isArray(dataPayload?.list)
        ? dataPayload
        : response;
  return Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.list)
      ? payload.list
      : Array.isArray(payload?.records)
        ? payload.records
        : [];
}

async function tryPostFirst(paths = [], body = {}) {
  for (const path of paths) {
    try {
      const response = await postQiyuOpenApi(path, body);
      const list = unwrapListResponse(response);
      if (list.length) return list;
    } catch (_error) {}
  }
  return [];
}

export function buildRobotFaqFilterOptions(records = []) {
  const robots = uniqueOptions(
    records
      .map((item) => normalizeRobotFaqRecord(item))
      .map((item) => ({
        value: item.robotId || item.robotName,
        label: item.robotName || item.robotId || '未命名机器人',
      }))
      .filter((item) => item.value),
  );
  const categories = uniqueOptions(
    records
      .map((item) => normalizeRobotFaqRecord(item))
      .map((item) => ({
        value: item.categoryId || item.categoryName,
        label: item.categoryName || item.categoryId || '未分类',
      }))
      .filter((item) => item.value),
  );
  return { robots, categories };
}

function mergeCategoryOptions(records = [], apiCategoryOptions = []) {
  const categoryNameMap = new Map();
  apiCategoryOptions.forEach((item) => {
    if (item?.value && item?.label) {
      categoryNameMap.set(String(item.value), item.label);
    }
  });
  return uniqueOptions(
    records
      .map((item) => normalizeRobotFaqRecord(item))
      .map((item) => {
        const value = item.categoryId || item.categoryName;
        const label =
          categoryNameMap.get(String(value)) || item.categoryName || categoryNameMap.get(String(item.categoryId)) || '';
        return {
          value,
          label: label || value,
        };
      })
      .filter((item) => item.value),
  );
}

export async function fetchRobotFaqFilterOptions(records = []) {
  const fallbackOptions = buildRobotFaqFilterOptions(records);
  const robotList = await tryPostFirst(['robot/list', 'robot/robot/list', 'robot/data/robot/list'], {});
  const robots = uniqueOptions([
    ...robotList
      .map((item) =>
        normalizeOptionRecord(
          item,
          ['id', 'robotId', 'botId', 'robot_id'],
          ['name', 'robotName', 'botName', 'robotTitle'],
        ),
      )
      .filter(Boolean),
    ...fallbackOptions.robots,
  ]);

  const categoryCandidates = [];
  const targetRobots = robots.length ? robots : fallbackOptions.robots;
  for (const robot of targetRobots) {
    const categoryList = await tryPostFirst(
      ['robot/data/category', 'robot/data/category/list', 'robot/data/knowledge/category/list'],
      { robotId: robot.value, botId: robot.value },
    );
    categoryCandidates.push(
      ...categoryList
        .map((item) =>
          normalizeOptionRecord(
            item,
            ['id', 'categoryId', 'cateId', 'classifyId', 'groupId'],
            [
              'name',
              'title',
              'label',
              'categoryName',
              'categoryFullName',
              'categoryPath',
              'cateName',
              'classifyName',
              'groupName',
              'pathName',
              'fullName',
            ],
          ),
        )
        .filter(Boolean),
    );
  }
  const apiCategories = uniqueOptions(categoryCandidates);

  return {
    robots,
    categories: uniqueOptions([
      ...apiCategories,
      ...mergeCategoryOptions(records, apiCategories),
      ...fallbackOptions.categories,
    ]),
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
