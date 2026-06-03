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
        if (item.taskType === 'answer' && item.content) {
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

  return { answer, traceId, logs };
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
      logs: payload.logs || payload.logList || [],
    };
  }
  return parseSseAnswer(text);
}
