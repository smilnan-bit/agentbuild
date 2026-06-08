import { AGENT_APP_KEY, AGENT_APP_SECRET, AGENT_OPENAPI_PREFIX, TENANT_GUID } from './config';
import { generateYsAuthHeaders } from './crypto';

export const AGENT_BIZ_TYPES = [
  { value: 0, label: '在线机器人' },
  { value: 2, label: '呼入机器人' },
  { value: 1, label: '智能质检' },
  { value: 3, label: 'AI 私域' },
];

function getBizTypeLabel(bizType) {
  return AGENT_BIZ_TYPES.find((item) => item.value === Number(bizType))?.label || '未知业务';
}

function normalizeAgent(agent, bizType) {
  return {
    ...agent,
    bizType: agent.bizType ?? bizType,
    bizTypeLabel: getBizTypeLabel(agent.bizType ?? bizType),
  };
}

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
    const hint = code === 403 ? '，请确认 AppKey/AppSecret 与 tenantGuid 是否匹配' : '';
    const error = new Error(`${data.message || `接口返回异常：${data.code}`}${hint}`);
    error.code = data.code;
    error.path = path;
    error.response = data;
    throw error;
  }
  return data;
}

function findAgentLogDetailId(value, depth = 0) {
  if (!value || depth > 5) return '';
  if (typeof value === 'string' || typeof value === 'number') {
    const text = String(value);
    return /^\d{12,}$/.test(text) ? text : '';
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const id = findAgentLogDetailId(item, depth + 1);
      if (id) return id;
    }
    return '';
  }
  if (typeof value !== 'object') return '';
  const directKeys = ['logDetailId', 'detailId', 'logId', 'recordId', 'monitorLogId', 'id'];
  for (const key of directKeys) {
    const id = findAgentLogDetailId(value[key], depth + 1);
    if (id) return id;
  }
  for (const item of Object.values(value)) {
    const id = findAgentLogDetailId(item, depth + 1);
    if (id) return id;
  }
  return '';
}

async function signedFetch(path, { method = 'GET', params = {}, body } = {}) {
  const bodyStr = method === 'GET' ? '' : JSON.stringify(body || {});
  const requestParams = { ...params };
  const query = new URLSearchParams();

  if (TENANT_GUID && !requestParams.tenantGuid && method === 'GET') {
    requestParams.tenantGuid = TENANT_GUID;
  }
  Object.entries(requestParams).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      query.set(key, String(value));
    }
  });
  const authHeaders = await generateYsAuthHeaders(AGENT_APP_KEY, AGENT_APP_SECRET, requestParams, bodyStr);
  const queryString = query.toString();

  const response = await fetch(`${AGENT_OPENAPI_PREFIX}/agent/${path}${queryString ? `?${queryString}` : ''}`, {
    method,
    headers: method === 'GET' ? authHeaders : { 'Content-Type': 'application/json;charset=utf-8', ...authHeaders },
    body: method === 'GET' ? undefined : bodyStr,
  });
  const text = await response.text();
  const data = parseResponseText(text);
  if (!response.ok) {
    throw new Error(`Agent 接口 ${path} 请求失败：HTTP ${response.status}`);
  }
  return assertSuccess(data, path);
}

async function agentGet(path, params = {}) {
  return signedFetch(path, { method: 'GET', params });
}

async function agentPost(path, body = {}) {
  return signedFetch(path, { method: 'POST', body: { tenantGuid: TENANT_GUID, ...body } });
}

async function fetchAgentListGroup(bizType) {
  const data = await agentGet('app/list', { tenantGuid: TENANT_GUID, bizType });
  const payload = data?.data || {};
  const list = payload.appList || payload.list || [];
  return {
    bizType,
    label: getBizTypeLabel(bizType),
    appConcurrentCount: payload.appConcurrentCount || 0,
    list: list.map((agent) => normalizeAgent(agent, bizType)),
  };
}

export async function fetchAgentList(bizType = 0) {
  const group = await fetchAgentListGroup(bizType);
  return group.list;
}

export async function fetchAllAgentList() {
  const results = await Promise.all(
    AGENT_BIZ_TYPES.map(async ({ value }) => {
      try {
        return await fetchAgentListGroup(value);
      } catch (error) {
        return {
          bizType: value,
          label: getBizTypeLabel(value),
          appConcurrentCount: 0,
          list: [],
          error,
        };
      }
    }),
  );

  const groups = results.map(({ error, ...group }) => group);
  const errors = results
    .filter((item) => item.error)
    .map((item) => ({
      bizType: item.bizType,
      label: item.label,
      message: item.error.message,
      code: item.error.code,
    }));
  const list = groups.flatMap((group) => group.list);

  if (!list.length && errors.length) {
    const message = errors.map((item) => `${item.label}：${item.message}`).join('；');
    throw new Error(message || '真实 Agent 列表读取失败');
  }

  return { list, groups, errors };
}

export async function fetchAgentDetail(appId) {
  const data = await agentGet('app/detail', { tenantGuid: TENANT_GUID, appId });
  return data?.data || null;
}

export async function fetchKnowledgeSpaces() {
  const data = await agentPost('knowledge/space/list', {});
  return data?.data || [];
}

export async function saveAgent(payload) {
  return agentPost('app/save', payload);
}

function parseSseAnswer(text) {
  const logs = [];
  let answer = '';
  let traceId = '';
  let logDetailId = '';
  const answerTaskTypes = new Set([
    'answer',
    'replyNodeAnswer',
    'endNodeAnswer',
    'third_agent_answer',
    'third_agent_nlp_answer',
  ]);

  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('data:'))
    .forEach((line) => {
      const raw = line.replace(/^data:\s*/, '');
      if (!raw || raw === '[DONE]') return;
      try {
        const item = JSON.parse(raw);
        logs.push(item);
        if (item.traceId) traceId = item.traceId;
        if (!logDetailId) logDetailId = findAgentLogDetailId(item);
        if (answerTaskTypes.has(item.taskType) && item.content) {
          if (item.taskState === 'response') {
            answer = item.content;
          } else {
            answer += item.content;
          }
        }
      } catch (_error) {
        logs.push({ taskType: 'raw', status: 'success', content: raw });
      }
    });

  return { answer, traceId, logDetailId, logs };
}

export async function runAgentChatTurn({ appId, query, chatHistories = [], sessionId, messageId }) {
  const body = {
    tenantGuid: TENANT_GUID,
    businessId: TENANT_GUID,
    appId: Number(appId),
    query,
    chatHistories,
    sessionId: sessionId || `auto-testing-${Date.now()}`,
    messageId: messageId || `msg-${Date.now()}`,
    qiyuSourceType: 3,
  };
  const bodyStr = JSON.stringify(body);
  const authHeaders = await generateYsAuthHeaders(AGENT_APP_KEY, AGENT_APP_SECRET, {}, bodyStr);
  const response = await fetch(`${AGENT_OPENAPI_PREFIX}/agent/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json;charset=utf-8', ...authHeaders },
    body: bodyStr,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Agent 聊天接口请求失败：HTTP ${response.status}`);
  }
  if (text.trim().startsWith('{')) {
    const data = assertSuccess(parseResponseText(text), 'chat');
    const payload = data?.data || {};
    return {
      answer: payload.answer || payload.content || payload.message || '',
      traceId: payload.traceId || '',
      logDetailId: findAgentLogDetailId(payload),
      logs: payload.logs || payload.logList || [],
    };
  }
  return parseSseAnswer(text);
}

export async function fetchAgentLogDetail(logId) {
  if (!logId) return null;
  const idParam = encodeURIComponent(logId);
  const proxyUrl = `/api/davinci-agent-log?id=${idParam}`;
  const gateUrl = `https://gate.qytest.netease.com/davinci/api/v2/agent/log/detail?id=${idParam}`;
  const requestDetail = async (url) => {
    const response = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: {
        Accept: 'application/json, text/plain, */*',
      },
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`调用日志详情接口请求失败：HTTP ${response.status}`);
    }
    const data = parseResponseText(text);
    if (data?.code !== undefined && Number(data.code) !== 200) {
      const message =
        Number(data.code) === 302
          ? '调用日志详情接口需要 gate.qytest.netease.com 登录态'
          : data.message || `调用日志详情接口返回异常：${data.code}`;
      throw new Error(message);
    }
    return data;
  };

  try {
    return await requestDetail(gateUrl);
  } catch (directError) {
    try {
      return await requestDetail(proxyUrl);
    } catch (proxyError) {
      throw new Error(`${directError.message}；代理访问失败：${proxyError.message}`);
    }
  }
}
