import { QIYU_APP_KEY, QIYU_APP_SECRET, QIYU_OPENAPI_PREFIX } from './config';
import { generateChecksum } from './crypto';

export const QIYU_EXPORT_FILE_PASSWORD = QIYU_APP_KEY.slice(0, 12);

function parseResponseText(text) {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (_error) {
    return { code: -1, message: text };
  }
}

function assertSuccess(data, path) {
  const code = Number(data?.code);
  if (data?.code !== undefined && code !== 200) {
    const hint =
      code === 14001
        ? '，请确认该 AppKey 是否属于七鱼线上 OpenAPI 环境'
        : code === 403
          ? '，请确认 AppKey/AppSecret 是否具备该企业七鱼接口权限'
          : '';
    const error = new Error(`${data.message || `接口返回异常：${data.code}`}${hint}`);
    error.code = data.code;
    error.path = path;
    error.response = data;
    throw error;
  }
  return data;
}

async function qiyuPost(path, body, options = {}) {
  const { prefix = 'export' } = options;
  const bodyStr = JSON.stringify(body);
  const { time, checksum } = await generateChecksum(QIYU_APP_SECRET, bodyStr);
  const query = new URLSearchParams({ appKey: QIYU_APP_KEY, time: String(time), checksum });
  const endpoint = prefix ? `${prefix}/${path}` : path;

  const response = await fetch(`${QIYU_OPENAPI_PREFIX}/${endpoint}?${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json;charset=utf-8' },
    body: bodyStr,
  });
  const text = await response.text();
  const data = parseResponseText(text);
  if (!response.ok) {
    throw new Error(`七鱼接口 ${path} 请求失败：HTTP ${response.status}`);
  }
  return assertSuccess(data, path);
}

export async function exportSessions(start, end) {
  return qiyuPost('session', { start: String(start), end: String(end) });
}

export async function checkExportTask(key) {
  return qiyuPost('session/check', { key });
}

export async function fetchSessionDetail(sessionId) {
  return qiyuPost('session/one', { sessionId });
}

export async function fetchSessionMessages(sessionId) {
  return qiyuPost('session/one/message', { sessionId });
}

export async function postQiyuOpenApi(path, body = {}) {
  return qiyuPost(path, body, { prefix: '' });
}

export async function fetchRobotKnowledgePage(mid = 0, size = 1000) {
  return postQiyuOpenApi('robot/data/knowledge', { mid, size });
}
