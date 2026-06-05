import { KNOWLEDGE_APP_KEY, KNOWLEDGE_APP_SECRET, KNOWLEDGE_OPENAPI_PREFIX } from './config';
import { generateYsAuthHeaders } from './crypto';

function parseResponseText(text) {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (_error) {
    return { code: -1, msg: text };
  }
}

function assertSuccess(data, path) {
  const code = Number(data?.code);
  if (data?.code !== undefined && code !== 200) {
    const message = data.msg || data.message || `接口返回异常：${data.code}`;
    const hint = code === 403 ? '，请确认当前租户是否已开通知识库 OpenAPI 配置' : '';
    const error = new Error(`${message}${hint}`);
    error.code = data.code;
    error.path = path;
    error.response = data;
    throw error;
  }
  return data;
}

function getDataList(data) {
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.data?.list)) return data.data.list;
  if (Array.isArray(data?.data?.data)) return data.data.data;
  if (Array.isArray(data?.list)) return data.list;
  return [];
}

function normalizeKnowledgeContent(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed === 'string') return parsed.trim();
    if (parsed && typeof parsed === 'object') {
      return Object.entries(parsed)
        .map(([key, content]) => `${key}：${content}`)
        .join('\n')
        .trim();
    }
  } catch (_error) {
    return text;
  }
  return text;
}

async function knowledgePost(path, body = {}) {
  const bodyStr = JSON.stringify(body);
  const authHeaders = await generateYsAuthHeaders(KNOWLEDGE_APP_KEY, KNOWLEDGE_APP_SECRET, {}, bodyStr);
  const response = await fetch(`${KNOWLEDGE_OPENAPI_PREFIX}/api/athena/openApi/external/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json;charset=utf-8', ...authHeaders },
    body: bodyStr,
  });
  const text = await response.text();
  const data = parseResponseText(text);
  if (!response.ok) {
    throw new Error(`知识库接口 ${path} 请求失败：HTTP ${response.status}`);
  }
  return assertSuccess(data, path);
}

export async function fetchKnowledgeSpacesFromOpenApi() {
  const data = await knowledgePost('getSpaceList', {});
  return getDataList(data);
}

export async function fetchKnowledgeDocs(spaceId) {
  const data = await knowledgePost('getDocList', { spaceId: Number(spaceId) });
  return getDataList(data);
}

export async function fetchKnowledgeSlices(spaceId, docId, pageNum = 1, pageSize = 20) {
  const data = await knowledgePost('docSliceList', {
    spaceId: Number(spaceId),
    docId: Number(docId),
    pageNum,
    pageSize,
  });
  return data?.data || {};
}

export async function fetchKnowledgeSnapshot(options = {}) {
  const { spaceLimit = 6, docLimitPerSpace = 8, slicePageSize = 20 } = options;
  const spaces = (await fetchKnowledgeSpacesFromOpenApi()).filter((item) => Number(item.status) === 1);
  const docs = [];
  const slices = [];

  for (const space of spaces.slice(0, spaceLimit)) {
    const docList = await fetchKnowledgeDocs(space.spaceId);
    const normalizedDocs = docList.map((doc) => ({
      ...doc,
      spaceId: doc.spaceId || space.spaceId,
      spaceName: space.spaceName,
    }));
    docs.push(...normalizedDocs);

    for (const doc of normalizedDocs.slice(0, docLimitPerSpace)) {
      const sliceData = await fetchKnowledgeSlices(space.spaceId, doc.docId, 1, slicePageSize);
      const faqSlices = sliceData.llmRagFaqKnowledgeList || [];
      const paraSlices = sliceData.llmRagParaKnowledgeList || [];
      slices.push(
        ...faqSlices.map((item) => ({
          ...item,
          type: 'faq',
          spaceId: space.spaceId,
          spaceName: space.spaceName,
          docId: doc.docId,
          docName: doc.docName,
          content: normalizeKnowledgeContent(item.originKnowledgeValue || item.knowledgeValue || ''),
        })),
        ...paraSlices.map((item) => ({
          ...item,
          type: 'paragraph',
          spaceId: space.spaceId,
          spaceName: space.spaceName,
          docId: doc.docId,
          docName: doc.docName,
          content: normalizeKnowledgeContent(item.originKnowledgeValue || item.knowledgeValue || item.keyWords || ''),
        })),
      );
    }
  }

  return { spaces, docs, slices };
}
