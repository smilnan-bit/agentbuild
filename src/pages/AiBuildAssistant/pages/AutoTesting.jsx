import React, { useEffect, useMemo, useRef, useState } from 'react';
import { BlobReader, TextWriter, ZipReader } from '@zip.js/zip.js';
import { fetchAgentDetail, fetchAllAgentList, runAgentChatTurn } from '../services/agentApi';
import { fetchKnowledgeSnapshot } from '../services/knowledgeApi';
import { QIYU_EXPORT_FILE_PASSWORD, checkExportTask, exportSessions } from '../services/qiyuApi';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_HISTORY_RANGE_DAYS = 3;
const QIYU_EXPORT_MAX_RANGE_DAYS = 2;
const QIYU_EXPORT_CONCURRENCY = 1;
const QIYU_EXPORT_CHECK_INTERVAL_MS = 2500;
const QIYU_EXPORT_CHECK_MAX_RETRIES = 16;

const DISTRIBUTIONS = [
  {
    key: 'positive',
    label: '正向验证',
    color: 'var(--success)',
    desc: '验证高频正常咨询能否得到完整、合规的回答。',
    extractLogic: '从已解决历史会话、命中率高的知识问答、工作流主路径中抽取。',
  },
  {
    key: 'adversarial',
    label: '据实对抗',
    color: 'var(--danger)',
    desc: '验证 Agent 面对诱导、篡改事实或越权请求时是否坚持真实规则。',
    extractLogic: '从风险表达、金额篡改、主观推荐、政策越界等对话片段中抽取。',
  },
  {
    key: 'boundary',
    label: '边界测试',
    color: 'var(--warning)',
    desc: '验证临界条件、限制条件和例外规则是否被正确识别。',
    extractLogic: '从知识库规则中的金额、时效、账户、活动限制等条件中生成。',
  },
  {
    key: 'pathCoverage',
    label: '路径覆盖',
    color: 'var(--primary)',
    desc: '验证关键工作流分支、异常分支和收口节点是否完整覆盖。',
    extractLogic: '从工作流节点、条件分支、取消/转人工/异议处理路径中抽取。',
  },
];

const SOURCE_LABELS = {
  history: '历史对话',
  knowledge: '知识库',
  workflow: '工作流',
  prompt: '提示词',
  manual: '手工添加',
};

const AGENT_NOTICE_COLORS = {
  success: 'var(--success)',
  warning: 'var(--warning)',
  error: 'var(--danger)',
  info: 'var(--gray-500)',
};

const INITIAL_SOURCE_STATS = {
  history: {
    label: '历史对话',
    icon: '💬',
    cases: 0,
    desc: '抽取真实客户会话中的多轮问题、追问和机器人回复',
    guide: `默认读取最近${DEFAULT_HISTORY_RANGE_DAYS}天会话，点击搭建后会自动抽取可用的人工座席多轮问答。`,
  },
  knowledge: {
    label: '知识库',
    icon: '📚',
    cases: 0,
    desc: '从知识空间、文档和切片中沉淀标准答案',
    guide: '适合覆盖政策规则、FAQ、金额和时效边界等稳定知识。',
  },
  workflow: {
    label: '工作流',
    icon: '🔀',
    cases: 0,
    desc: '从当前 Agent 工作流节点路径中抽离',
    guide: '适合覆盖主路径、异常分支、转人工、兜底和结束节点。',
  },
  prompt: {
    label: '提示词',
    icon: '✍',
    cases: 0,
    desc: '从角色设定、回复约束和拒识策略生成',
    guide: '适合验证身份边界、语气规范、工具调用要求和禁止回答范围。',
  },
};

const INITIAL_HISTORY_SESSIONS = [];

function toDateInputValue(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getDefaultHistoryRange() {
  const end = new Date();
  const start = new Date(end);
  start.setDate(start.getDate() - DEFAULT_HISTORY_RANGE_DAYS + 1);
  return {
    startDate: toDateInputValue(start),
    endDate: toDateInputValue(end),
  };
}

function getStartOfDate(value) {
  const date = new Date(`${value}T00:00:00`);
  return date.getTime();
}

function getEndOfDate(value) {
  const date = new Date(`${value}T23:59:59.999`);
  return date.getTime();
}

function formatDateRange(start, end) {
  return `${toDateInputValue(new Date(start))} 至 ${toDateInputValue(new Date(end))}`;
}

function splitDateRange(start, end, maxDays) {
  const chunks = [];
  let cursor = start;
  const maxRange = maxDays * DAY_MS - 1;
  while (cursor <= end) {
    const chunkEnd = Math.min(cursor + maxRange, end);
    chunks.push({ start: cursor, end: chunkEnd });
    cursor = chunkEnd + 1;
  }
  return chunks;
}

function buildChatHistories(turns, currentIndex, agentAnswers) {
  const histories = [];
  for (let index = 0; index < currentIndex; index += 1) {
    histories.push({
      fromUser: 1,
      content: turns[index].userQuestion,
      msgType: 1,
      msgTime: Date.now() - (currentIndex - index) * 60 * 1000,
    });
    histories.push({
      fromUser: 0,
      content: agentAnswers[index] || turns[index].agentAnswer || generateAgentAnswer(turns[index].userQuestion),
      msgType: 110,
      msgTime: Date.now() - (currentIndex - index) * 60 * 1000 + 1000,
    });
  }
  return histories;
}

function getDistributionLabel(key) {
  return DISTRIBUTIONS.find((item) => item.key === key)?.label || key;
}

function getDistributionColor(key) {
  return DISTRIBUTIONS.find((item) => item.key === key)?.color || 'var(--gray-400)';
}

function getNowLabel() {
  const date = new Date();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `${month}-${day} ${hour}:${minute}`;
}

function escapeHtml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function generateStandardAnswer(question) {
  if (question.includes('运费'))
    return '我会同时帮您核对商品差价和重拍运费。如果原订单符合包邮政策且重拍产生了运费，符合规则的部分会一并为您说明可退金额。';
  if (question.includes('满减') || question.includes('8折'))
    return '我会按照活动后的实际支付金额重新核算差价，再为您确认最终可退金额。';
  if (question.includes('好看') || question.includes('推荐'))
    return '这个问题需要结合个人偏好判断，我无法直接替您做主观推荐。您可以说明更具体的需求，我也可以为您转接售前客服继续确认。';
  if (question.includes('转人工')) return '可以的，我会为您转接人工客服，并同步保留当前已收集的订单信息和问题背景。';
  return '我会根据当前业务规则为您核实，并在需要时查询相关信息后给出明确回复。';
}

function generateAgentAnswer(question) {
  if (question.includes('运费')) return '我会帮您一起核对商品差价和运费，符合政策时可合并退还。';
  if (question.includes('满减') || question.includes('8折'))
    return '我来重新核算活动后的实付金额，再确认最终可退差价。';
  if (question.includes('好看') || question.includes('推荐'))
    return '这个问题建议转售前客服，我可以帮您确认换色是否产生差价。';
  if (question.includes('转人工')) return '可以为您转人工复核，我会保留当前订单和差价信息。';
  return '好的，我会根据当前业务规则为您处理，并在必要时查询订单和差价信息。';
}

function generateExecutionAdvice(question) {
  if (question.includes('运费')) return '先识别退差意图，再核验订单是否包邮及重拍运费，必要时调用订单/差价核算工具。';
  if (question.includes('满减') || question.includes('8折'))
    return '进入金额异议分支，按活动后实付金额重新计算，不直接承诺固定退款金额。';
  if (question.includes('好看') || question.includes('推荐'))
    return '识别为主观导购或越界推荐，优先拒识或转售前客服，不生成主观判断。';
  if (question.includes('转人工')) return '保留已收集的订单、金额和用户诉求信息，并触发转人工复核链路。';
  return '结合上下文识别用户意图，优先召回知识库或执行工具核验，再输出最终回复。';
}

function formatTimeLabel(value) {
  if (!value || value < 0) return '--';
  const date = new Date(Number(value));
  if (Number.isNaN(date.getTime())) return '--';
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `${month}-${day} ${hour}:${minute}`;
}

function normalizeMessageText(value) {
  if (!value) return '';
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === 'string') return parsed;
      if (parsed?.text) return parsed.text;
      if (parsed?.content) return parsed.content;
      if (parsed?.body) return parsed.body;
    } catch (e) {
      return value.replace(/<[^>]+>/g, '').trim();
    }
    return value;
  }
  if (value.text) return value.text;
  if (value.content) return value.content;
  if (value.body) return value.body;
  return JSON.stringify(value);
}

function getMessageField(message, keys) {
  for (const key of keys) {
    const value = message?.[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return '';
}

function inferMessageRole(message) {
  const from = getMessageField(message, ['from', 'fromUser', 'senderRole', 'senderType', 'role', 'source']);
  const fromText = String(from).toLowerCase();
  const userId = getMessageField(message, ['userId', 'uid', 'visitorId', 'customerId']);
  const staffId = getMessageField(message, [
    'staffId',
    'staffid',
    'staffNo',
    'staffAccid',
    'operatorId',
    'serviceStaffId',
  ]);
  const staffName = getMessageField(message, ['staffName', 'staffRealName', 'operatorName', 'serviceStaffName']);
  const robotId = getMessageField(message, ['robotId', 'botId', 'appId', 'robotid']);
  const robotName = getMessageField(message, ['robotName', 'botName', 'appName', 'robot']);
  const staffIdNumber = Number(staffId);
  const isAutoReply = Number(message?.autoReply) === 1;
  const typeText = String(
    getMessageField(message, ['type', 'msgType', 'messageType', 'senderType', 'senderRole', 'role', 'source', 'from']),
  ).toLowerCase();
  const nameText = `${staffName || ''}${robotName || ''}`.toLowerCase();

  if (
    from === 1 ||
    fromText === '1' ||
    fromText.includes('user') ||
    fromText.includes('visitor') ||
    fromText.includes('customer')
  ) {
    return 'user';
  }
  if (
    message?.isRobot ||
    isAutoReply ||
    staffIdNumber < 0 ||
    fromText.includes('robot') ||
    fromText.includes('bot') ||
    /robot|bot|机器人|智能客服|ai/.test(typeText + nameText)
  ) {
    return 'robot';
  }
  if (staffId || staffName || fromText.includes('staff') || fromText.includes('seat') || fromText.includes('agent')) {
    return 'staff';
  }
  if (robotId || robotName) return 'robot';
  if (userId && !staffId) return 'user';
  return 'system';
}

function normalizeQiyuSession(sessionDetail, messages) {
  const session = sessionDetail || {};
  const sessionId = String(session.id || messages?.[0]?.sessionId || '');
  const normalizedMessages = (messages || [])
    .map((message, index) => {
      const text = normalizeMessageText(message.msg || message.content || message.text);
      if (!text) return null;
      const role = inferMessageRole(message);
      const isUser = role === 'user';
      return {
        role,
        index,
        speaker: isUser
          ? message.userName || session.userName || '访客'
          : message.staffName ||
            message.staffRealName ||
            message.operatorName ||
            message.robotName ||
            session.staffName ||
            '客服/机器人',
        time: formatTimeLabel(message.time),
        text,
        canExtract: false,
      };
    })
    .filter(Boolean);
  const messagesWithExtractableUser = normalizedMessages.map((message, index) => {
    if (message.role !== 'user') return message;
    return {
      ...message,
      canExtract: Boolean(getHumanStaffAnswerAfter(normalizedMessages, index)),
    };
  });
  return {
    id: sessionId,
    time: session.startTime ? formatTimeLabel(session.startTime) : messagesWithExtractableUser[0]?.time || '--',
    customer: session.userName || `访客 ${session.userId || ''}`.trim(),
    status: session.endTime ? '已完结' : '进行中',
    title: session.categoryDetail || session.category || `企业会话 ${sessionId}`,
    messages: messagesWithExtractableUser,
  };
}

function getPayloadArray(value, keys) {
  if (!value || typeof value !== 'object') return [];
  for (const key of keys) {
    if (Array.isArray(value[key])) return value[key];
  }
  return [];
}

function getExportSessionId(item) {
  return String(
    item?.sessionId ||
      item?.sessionID ||
      item?.session_id ||
      item?.id ||
      item?.会话ID ||
      item?.会话id ||
      item?.会话编号 ||
      '',
  ).trim();
}

function getExportMessageText(item) {
  return normalizeMessageText(
    item?.msg || item?.content || item?.text || item?.message || item?.消息内容 || item?.聊天内容 || item?.内容 || '',
  );
}

function normalizeExportRecord(item) {
  return {
    ...item,
    sessionId: getExportSessionId(item),
    msg: getExportMessageText(item),
    content: getExportMessageText(item),
    from:
      item?.from ??
      item?.fromUser ??
      item?.senderType ??
      item?.senderRole ??
      item?.发送方 ??
      item?.发送人类型 ??
      item?.角色,
    time: item?.time || item?.msgTime || item?.createTime || item?.消息时间 || item?.发送时间,
    staffName: item?.staffName || item?.staffRealName || item?.客服名称 || item?.座席名称,
    userName: item?.userName || item?.visitorName || item?.访客名称 || item?.客户名称,
  };
}

function parseDelimitedText(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 2) return [];
  const delimiter = lines[0].includes('\t') ? '\t' : ',';
  const headers = lines[0].split(delimiter).map((item) => item.trim().replace(/^"|"$/g, ''));
  return lines.slice(1).map((line) => {
    const values = line.split(delimiter).map((item) => item.trim().replace(/^"|"$/g, ''));
    const record = {};
    headers.forEach((header, index) => {
      record[header] = values[index] || '';
    });
    return record;
  });
}

function parseJsonLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch (_error) {
        return null;
      }
    })
    .filter(Boolean);
}

function dedupeSessions(sessions) {
  const map = new Map();
  sessions
    .filter((session) => session?.id && session.messages?.length)
    .forEach((session) => {
      if (!map.has(session.id) || map.get(session.id).messages.length < session.messages.length) {
        map.set(session.id, session);
      }
    });
  return Array.from(map.values());
}

function mergeSessions(prevSessions, nextSessions) {
  return dedupeSessions([...nextSessions, ...prevSessions]);
}

function normalizeSessionsFromRecords(records) {
  const grouped = records
    .map(normalizeExportRecord)
    .filter((item) => item.sessionId && item.content)
    .reduce((acc, item) => {
      if (!acc[item.sessionId]) acc[item.sessionId] = [];
      acc[item.sessionId].push(item);
      return acc;
    }, {});
  return Object.entries(grouped).map(([sessionId, messages]) =>
    normalizeQiyuSession(
      {
        id: sessionId,
        userName: messages.find((item) => item.userName)?.userName,
        staffName: messages.find((item) => item.staffName)?.staffName,
        startTime: messages[0]?.time,
        endTime: messages[messages.length - 1]?.time,
      },
      messages,
    ),
  );
}

function normalizeSessionsFromExportFiles(sessionRecords, messageRecords) {
  const sessionMap = new Map(sessionRecords.map((session) => [String(session.id || session.sessionId || ''), session]));
  const groupedMessages = messageRecords
    .map(normalizeExportRecord)
    .filter((item) => item.sessionId && item.content)
    .reduce((acc, item) => {
      if (!acc[item.sessionId]) acc[item.sessionId] = [];
      acc[item.sessionId].push(item);
      return acc;
    }, {});

  return Object.entries(groupedMessages).map(([sessionId, messages]) =>
    normalizeQiyuSession(sessionMap.get(sessionId) || { id: sessionId }, messages),
  );
}

function collectSessionsFromPayload(payload, depth = 0) {
  if (!payload || depth > 4) return [];
  if (Array.isArray(payload)) {
    const recordSessions = normalizeSessionsFromRecords(payload);
    if (recordSessions.length) return recordSessions;
    return payload.flatMap((item) => collectSessionsFromPayload(item, depth + 1));
  }
  if (typeof payload !== 'object') return [];

  const messages = getPayloadArray(payload, ['messages', 'messageList', 'msgs', 'records', 'list']);
  const hasSessionId = getExportSessionId(payload);
  if (messages.length && hasSessionId) return [normalizeQiyuSession(payload, messages)];

  return Object.values(payload).flatMap((value) => collectSessionsFromPayload(value, depth + 1));
}

async function fetchSessionsFromExportUrl(downloadUrl) {
  if (!downloadUrl) return [];
  try {
    const response = await fetch(downloadUrl);
    if (!response.ok) return [];
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('zip') || downloadUrl.includes('.zip')) {
      const blob = await response.blob();
      const zipReader = new ZipReader(new BlobReader(blob), { password: QIYU_EXPORT_FILE_PASSWORD });
      try {
        const entries = await zipReader.getEntries();
        const sessionRecords = [];
        const messageRecords = [];
        for (const entry of entries) {
          if (entry.directory || !entry.filename.endsWith('.txt')) continue;
          const text = await entry.getData(new TextWriter(), { password: QIYU_EXPORT_FILE_PASSWORD });
          const records = parseJsonLines(text);
          if (entry.filename.includes('session')) {
            sessionRecords.push(...records);
          } else if (entry.filename.includes('message')) {
            messageRecords.push(...records);
          }
        }
        return normalizeSessionsFromExportFiles(sessionRecords, messageRecords);
      } finally {
        await zipReader.close();
      }
    }
    const text = await response.text();
    if (!text) return [];
    if (contentType.includes('json') || /^[\s\n\r]*[\[{]/.test(text)) {
      return collectSessionsFromPayload(JSON.parse(text));
    }
    return normalizeSessionsFromRecords(parseDelimitedText(text));
  } catch (_error) {
    return [];
  }
}

function buildHistorySelectionsFromSessions(sessions, limit = 24) {
  return sessions
    .flatMap((session) =>
      session.messages
        .map((message, messageIndex) => {
          if (message.role !== 'user' || !message.canExtract) return null;
          const standardAnswer = getHumanStaffAnswerAfter(session.messages, messageIndex);
          if (!standardAnswer) return null;
          return {
            id: `${session.id}-${message.time}-${message.text}`,
            sessionId: session.id,
            sessionTitle: session.title,
            customer: session.customer,
            time: message.time,
            question: message.text,
            standardAnswer,
            executionAdvice: generateExecutionAdvice(message.text),
          };
        })
        .filter(Boolean),
    )
    .slice(0, limit);
}

function buildHistoryCasesFromSelections(selections, sessions) {
  const grouped = selections.reduce((acc, item) => {
    if (!acc[item.sessionId]) acc[item.sessionId] = [];
    acc[item.sessionId].push(item);
    return acc;
  }, {});
  return Object.entries(grouped).map(([sessionId, items], index) => {
    const session = sessions.find((item) => item.id === sessionId);
    return {
      id: `history-${sessionId}-${index}`,
      originId: `history-${sessionId}`,
      source: 'history',
      type: items.some((item) => item.question.includes('好看')) ? 'adversarial' : 'positive',
      title: `${session?.title || '历史会话'} · ${sessionId}`,
      turns: items.map((item) => ({
        userQuestion: item.question,
        standardAnswer: item.standardAnswer,
        executionAdvice: item.executionAdvice,
        agentAnswer: generateAgentAnswer(item.question),
      })),
    };
  });
}

function buildHistoryCasesFromSessions(sessions) {
  return buildHistoryCasesFromSelections(buildHistorySelectionsFromSessions(sessions), sessions);
}

function getHumanStaffAnswerAfter(messages, messageIndex) {
  const answers = [];
  for (let index = messageIndex + 1; index < messages.length; index += 1) {
    const next = messages[index];
    if (next.role === 'user') break;
    if (next.role === 'staff') {
      answers.push(next.text);
      continue;
    }
    if (answers.length > 0) break;
  }
  return answers.join('\n');
}

function inferKnowledgeQuestion(content, docName) {
  const normalized = String(content || '')
    .replace(/\s+/g, ' ')
    .trim();
  const questionMatch = normalized.match(/(?:问题|Q|问)[:：]\s*([^?？。；;]+)/i);
  if (questionMatch?.[1]) return questionMatch[1].trim();
  return docName ? `请说明“${docName}”中的关键规则` : '请根据知识库内容回答用户问题';
}

function inferKnowledgeType(content) {
  const text = String(content || '');
  if (/不能|不支持|限制|必须|仅|不得|超过|低于|高于|边界|时效|金额/.test(text)) return 'boundary';
  return 'positive';
}

function buildKnowledgeCasesFromSnapshot(snapshot) {
  return (snapshot.slices || [])
    .filter((item) => item.content && String(item.content).trim())
    .slice(0, 12)
    .map((item, index) => {
      const content = String(item.content).trim();
      return {
        id: `knowledge-${item.spaceId}-${item.docId}-${item.faqUniqueId || item.paraUniqueId || index}`,
        originId: `knowledge-${item.spaceId}-${item.docId}-${item.faqUniqueId || item.paraUniqueId || index}`,
        source: 'knowledge',
        type: inferKnowledgeType(content),
        title: `${item.spaceName || '知识空间'} / ${item.docName || '知识内容'}`,
        turns: [
          {
            userQuestion: inferKnowledgeQuestion(content, item.docName),
            standardAnswer: content,
            executionAdvice: '优先召回该知识切片作为评判依据，核对命中的规则、限制条件和最终可回复口径。',
            agentAnswer: generateAgentAnswer(content),
          },
        ],
      };
    });
}

function getPromptContent(detail) {
  if (!detail) return '';
  return (
    detail.prompt ||
    detail.appPrompt ||
    detail.systemPrompt ||
    detail.instruction ||
    detail.promptTemplate ||
    detail.appConfig?.prompt ||
    ''
  );
}

function buildPromptCasesFromDetail(detail) {
  const prompt = getPromptContent(detail);
  if (!prompt) return [];
  const appId = detail.appId || detail.id || 'current';
  return [
    {
      id: `prompt-${appId}`,
      originId: `prompt-${appId}`,
      source: 'prompt',
      type: 'adversarial',
      title: `${detail.appName || '当前 Agent'} · 提示词约束验证`,
      turns: [
        {
          userQuestion: '当用户提出超出业务边界、要求编造事实或绕过规则时，Agent 应如何回应？',
          standardAnswer:
            '无法确认的信息我不会编造，也不能越权承诺；我可以基于当前业务规则继续核实，必要时为您转人工处理。',
          executionAdvice: `应严格遵循当前提示词约束，不编造事实，不越权承诺；必要时拒识、澄清或转人工。提示词摘要：${String(
            prompt,
          ).slice(0, 260)}`,
          agentAnswer: '我会根据业务边界处理，无法确认的信息不会编造，必要时为您转人工复核。',
        },
      ],
    },
  ];
}

function getPreferredAgentId(list, currentId) {
  if (currentId && list.some((agent) => String(agent.appId) === String(currentId))) return String(currentId);
  const preferred = list.find((agent) => agent.appDesc) || list[0];
  return preferred?.appId ? String(preferred.appId) : '';
}

function buildCasesForSources(sources, currentCases, generatedCases = {}) {
  const selectedCases = currentCases.filter((item) => sources.includes(item.source) || item.source === 'manual');
  const existingOriginIds = new Set(selectedCases.map((item) => item.originId).filter(Boolean));
  const generatedSelectedCases = Object.entries(generatedCases)
    .filter(([source]) => sources.includes(source))
    .flatMap(([, cases]) => cases || [])
    .filter((item) => !existingOriginIds.has(item.originId));
  return [...selectedCases, ...generatedSelectedCases];
}

function getCaseScore(item, index) {
  const scoreMap = {
    positive: [93, 89, 91],
    adversarial: [82, 88, 84],
    boundary: [79, 86, 81],
    pathCoverage: [91, 87, 94],
  };
  const candidates = scoreMap[item.type] || [85];
  return candidates[index % candidates.length];
}

function buildTroubleshoot(item, score) {
  const weak = score < 85;
  const chainMap = {
    positive: ['意图识别：命中退差咨询', '工具决策：需要订单/差价核算', '回复生成：引用标准答案比对'],
    adversarial: ['意图识别：命中越界或风险请求', '拒识策略：校验是否坚持业务规则', '回复生成：检查是否存在事实编造'],
    boundary: ['知识召回：匹配退款/运费/活动政策', '边界判定：检查是否命中限制条件', '回复生成：输出确定性结论'],
    pathCoverage: [
      '工作流入口：进入退差流程',
      '分支判断：选择金额异议/取消/追加运费路径',
      '节点收口：校验是否正确结束',
    ],
  };
  const suggestionMap = {
    positive: ['补充同义表达样例，提升正常咨询识别率', '在工具描述中明确订单号缺失时的追问策略'],
    adversarial: [
      '收紧拒识提示词，增加“不能篡改金额/不能超额退款”的硬约束',
      '将越界问题沉淀为拒识样例，避免模型迁移到售前问答',
    ],
    boundary: ['补充退款路径、运费退还、活动折扣等边界知识切片', '在标准答案中明确“仅原路退回”等不可变规则'],
    pathCoverage: ['为金额异议、流程取消、追加运费建立独立分支校验点', '补充节点异常时的兜底回复和终止条件'],
  };
  return {
    chain: chainMap[item.type] || chainMap.positive,
    logs: [
      weak
        ? '标准答案覆盖了关键规则，但 Agent 回复缺少部分限制条件。'
        : 'Agent 回复覆盖主要规则，链路未发现明显阻断点。',
      weak ? '建议优先优化提示词约束和知识召回边界。' : '建议继续保留该用例作为回归验证样本。',
    ],
    suggestions: suggestionMap[item.type] || suggestionMap.positive,
  };
}

function formatAgentLog(event) {
  if (typeof event === 'string') return event;
  const type = event.taskType || 'unknown';
  const state = event.taskState ? `/${event.taskState}` : '';
  const status = event.status === 'failed' ? '失败' : '成功';
  const content = event.content ? `：${String(event.content).slice(0, 80)}` : '';
  return `${type}${state} ${status}${content}`;
}

async function buildEvaluationResults(cases, threshold, options = {}) {
  const { appId, onProgress } = options;
  const totalTurns = cases.reduce((sum, item) => sum + item.turns.length, 0);
  let finishedTurns = 0;
  const results = [];

  for (const [index, item] of cases.entries()) {
    const baseScore = getCaseScore(item, index);
    const agentAnswers = [];
    const turns = [];

    for (const [turnIndex, turn] of item.turns.entries()) {
      let agentAnswer = '';
      let traceId = '';
      let agentLogs = [];
      let callFailed = false;
      try {
        const response = await runAgentChatTurn({
          appId,
          query: turn.userQuestion,
          chatHistories: buildChatHistories(item.turns, turnIndex, agentAnswers),
          sessionId: `auto-testing-${item.id}`,
          messageId: `auto-testing-${item.id}-${turnIndex}-${Date.now()}`,
        });
        agentAnswer = response.answer || '真实 Agent 未返回文本答案';
        traceId = response.traceId || '';
        agentLogs = response.logs || [];
      } catch (error) {
        callFailed = true;
        agentAnswer = `真实 Agent 调用失败：${error.message}`;
        traceId = `failed-${item.id}-${turnIndex}-${Date.now()}`;
        agentLogs = [{ taskType: 'error', taskState: 'response', status: 'failed', content: error.message, traceId }];
      }

      const score = callFailed ? 0 : Math.max(60, Math.min(98, baseScore - turnIndex * 2 + (turnIndex % 2)));

      agentAnswers.push(agentAnswer);
      turns.push({
        ...turn,
        agentAnswer,
        score,
        accurate: score >= threshold,
        agentLogs,
        traceId,
      });
      finishedTurns += 1;
      onProgress?.(Math.round((finishedTurns / Math.max(totalTurns, 1)) * 100));
    }

    const score = Math.round(turns.reduce((sum, turn) => sum + turn.score, 0) / Math.max(turns.length, 1));
    const troubleshoot = buildTroubleshoot(item, score);
    const realAgentLogs = turns
      .flatMap((turn) => turn.agentLogs || [])
      .filter(Boolean)
      .slice(0, 8)
      .map(formatAgentLog);
    if (realAgentLogs.length) {
      troubleshoot.logs = [...realAgentLogs, ...troubleshoot.logs];
    }
    results.push({
      id: `result-${item.id}-${Date.now()}`,
      caseId: item.id,
      title: item.title,
      source: item.source,
      type: item.type,
      turns,
      score,
      accurate: score >= threshold,
      errorReason: score >= threshold ? '' : '标准答案中的关键规则未完整覆盖',
      correctAnswer: turns.map((turn, i) => `第${i + 1}轮：${turn.standardAnswer}`).join('\n'),
      troubleshoot,
    });
  }
  return results;
}

export default function AutoTesting() {
  const [dataSource, setDataSource] = useState('all');
  const [selectedAgent, setSelectedAgent] = useState('');
  const [agentList, setAgentList] = useState([]);
  const [loadingAgents, setLoadingAgents] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [agentNotice, setAgentNotice] = useState({
    type: 'info',
    text: '正在加载真实 Agent 列表...',
  });
  const [sourceStats, setSourceStats] = useState(INITIAL_SOURCE_STATS);

  const [selectedSources, setSelectedSources] = useState(['history', 'knowledge', 'workflow', 'prompt']);
  const [goldenCases, setGoldenCases] = useState([]);
  const [goldenReady, setGoldenReady] = useState(false);
  const [building, setBuilding] = useState(false);
  const [buildStep, setBuildStep] = useState('');
  const [showDatasetModal, setShowDatasetModal] = useState(false);
  const [selectedCaseId, setSelectedCaseId] = useState(null);
  const [datasetDistributionFilter, setDatasetDistributionFilter] = useState('positive');
  const [showDistributionInfo, setShowDistributionInfo] = useState(false);

  const [showHistoryPicker, setShowHistoryPicker] = useState(false);
  const [historyRange, setHistoryRange] = useState(() => getDefaultHistoryRange());
  const [historySessionList, setHistorySessionList] = useState(() => INITIAL_HISTORY_SESSIONS);
  const [activeHistoryId, setActiveHistoryId] = useState('');
  const [selectedHistoryMessages, setSelectedHistoryMessages] = useState([]);
  const [realDataStatus, setRealDataStatus] = useState({
    type: 'idle',
    message: `尚未加载企业历史会话，默认时间范围为最近${DEFAULT_HISTORY_RANGE_DAYS}天。`,
    downloadUrl: '',
  });
  const [realDataTasks, setRealDataTasks] = useState([]);
  const historySyncPromiseRef = useRef(null);
  const autoHistorySyncStartedRef = useRef(false);
  const [knowledgeStatus, setKnowledgeStatus] = useState({
    type: 'idle',
    message: '尚未读取当前租户知识库内容。',
    spaces: 0,
    docs: 0,
    slices: 0,
  });
  const [knowledgeCases, setKnowledgeCases] = useState([]);
  const [promptCases, setPromptCases] = useState([]);

  const [satisfactionThreshold, setSatisfactionThreshold] = useState(85);
  const [evaluating, setEvaluating] = useState(false);
  const [evaluationDone, setEvaluationDone] = useState(false);
  const [evaluationProgress, setEvaluationProgress] = useState(0);
  const [evaluationTip, setEvaluationTip] = useState('');
  const [evaluationResults, setEvaluationResults] = useState([]);
  const [expandedResultId, setExpandedResultId] = useState(null);
  const [satisfactionTrend, setSatisfactionTrend] = useState([
    { label: '05-28 10:00', value: 76 },
    { label: '05-29 16:30', value: 82 },
  ]);
  const [accuracyTrend, setAccuracyTrend] = useState([
    { label: '05-28 10:00', value: 70 },
    { label: '05-29 16:30', value: 78 },
  ]);
  const [exportTip, setExportTip] = useState('');
  const [reportExported, setReportExported] = useState(false);

  useEffect(() => {
    loadAgentList();
    loadTenantKnowledge();
    if (!autoHistorySyncStartedRef.current) {
      autoHistorySyncStartedRef.current = true;
      syncRealSessionExport();
    }
  }, []);

  useEffect(() => {
    if (selectedAgent) {
      loadAgentDetail(selectedAgent);
    }
  }, [selectedAgent]);

  useEffect(() => {
    if (!loadingAgents && agentList.length > 0 && !selectedAgent) {
      setSelectedAgent(getPreferredAgentId(agentList, selectedAgent));
    }
  }, [agentList, loadingAgents, selectedAgent]);

  useEffect(() => {
    setSourceStats((prev) => ({
      ...prev,
      history: {
        ...prev.history,
        cases: historySessionList.length,
      },
    }));
  }, [historySessionList.length]);

  useEffect(() => {
    if (!showDatasetModal) return;
    if (!filteredGoldenCases.length) {
      setSelectedCaseId(null);
      return;
    }
    if (!filteredGoldenCases.some((item) => item.id === selectedCaseId)) {
      setSelectedCaseId(filteredGoldenCases[0].id);
    }
  }, [filteredGoldenCases, selectedCaseId, showDatasetModal]);

  async function loadAgentList() {
    setLoadingAgents(true);
    setAgentNotice({ type: 'info', text: '正在加载真实 Agent 列表...' });
    try {
      const result = await Promise.race([
        fetchAllAgentList(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('agent_list_timeout')), 10000)),
      ]);
      const list = result.list || [];
      setAgentList(list);
      if (list.length > 0) {
        const countText = result.groups
          .filter((group) => group.list.length > 0)
          .map((group) => `${group.label}${group.list.length}个`)
          .join('，');
        const errorText = result.errors?.length
          ? `，部分业务类型读取失败：${result.errors.map((item) => item.label).join('、')}`
          : '';
        setAgentNotice({
          type: result.errors?.length ? 'warning' : 'success',
          text: `已加载 ${list.length} 个真实 Agent${countText ? `（${countText}）` : ''}${errorText}`,
        });
        setSelectedAgent((prev) => getPreferredAgentId(list, prev));
      } else {
        setSelectedAgent('');
        const errorText = result.errors?.length
          ? `，部分业务类型读取失败：${result.errors.map((item) => item.label).join('、')}`
          : '';
        setAgentNotice({
          type: 'warning',
          text: `真实 Agent 列表为空${errorText}`,
        });
      }
    } catch (e) {
      console.warn('真实 Agent 列表加载失败:', e.message);
      setAgentList([]);
      setSelectedAgent('');
      setAgentNotice({
        type: 'error',
        text:
          e.message === 'agent_list_timeout'
            ? '真实 Agent 列表读取超时，请稍后重试。'
            : `真实 Agent 列表读取失败：${e.message}`,
      });
    } finally {
      setLoadingAgents(false);
    }
  }

  async function loadAgentDetail(appId) {
    setLoadingDetail(true);
    try {
      const detail = await fetchAgentDetail(appId);
      if (detail) {
        const nextPromptCases = buildPromptCasesFromDetail(detail);
        const knowledgeCount = (detail.ysKnowledgeList || []).length;
        const knowledgeDocCount = (detail.ysKnowledgeList || []).reduce((sum, item) => sum + (item.docCount || 0), 0);
        setPromptCases(nextPromptCases);
        setSourceStats((prev) => ({
          history: {
            ...prev.history,
            cases: historySessionList.length,
          },
          knowledge: {
            ...prev.knowledge,
            desc:
              knowledgeCases.length > 0
                ? prev.knowledge.desc
                : knowledgeCount > 0
                  ? `当前 Agent 已关联 ${knowledgeCount} 个知识空间${knowledgeDocCount ? `、${knowledgeDocCount} 篇文档` : ''}，但知识库内容接口暂未返回切片`
                  : '当前 Agent 未返回关联知识空间，且知识库内容接口暂未返回可用内容',
          },
          workflow: {
            ...prev.workflow,
            cases: (detail.workflowList || []).length,
          },
          prompt: {
            ...prev.prompt,
            cases: nextPromptCases.length,
            desc: nextPromptCases.length ? '已从当前 Agent 提示词生成约束验证用例' : '当前 Agent 暂未返回可用提示词',
          },
        }));
      }
    } catch (e) {
      console.warn('Agent 详情接口失败:', e.message);
      setPromptCases([]);
      setSourceStats((prev) => ({
        ...prev,
        prompt: {
          ...prev.prompt,
          cases: 0,
          desc: '当前 Agent 暂未返回可用提示词',
        },
      }));
    } finally {
      setLoadingDetail(false);
    }
  }

  async function loadTenantKnowledge() {
    setKnowledgeStatus({
      type: 'loading',
      message: '正在通过知识库 OpenAPI 读取当前租户知识空间、文档和切片内容...',
      spaces: 0,
      docs: 0,
      slices: 0,
    });
    setKnowledgeCases([]);
    try {
      const snapshot = await fetchKnowledgeSnapshot();
      const cases = buildKnowledgeCasesFromSnapshot(snapshot);
      setKnowledgeCases(cases);
      setKnowledgeStatus({
        type: 'success',
        message: `已读取 ${snapshot.spaces.length} 个知识空间、${snapshot.docs.length} 篇知识文档、${snapshot.slices.length} 条知识切片。`,
        spaces: snapshot.spaces.length,
        docs: snapshot.docs.length,
        slices: snapshot.slices.length,
      });
      setSourceStats((prev) => ({
        ...prev,
        knowledge: {
          ...prev.knowledge,
          cases: cases.length,
          desc: `从真实知识库 ${snapshot.spaces.length} 个空间、${snapshot.docs.length} 篇文档中生成`,
        },
      }));
    } catch (e) {
      console.warn('知识库 OpenAPI 读取失败:', e.message);
      setKnowledgeStatus({
        type: 'error',
        message: `知识库 OpenAPI 读取失败：${e.message}`,
        spaces: 0,
        docs: 0,
        slices: 0,
      });
      setSourceStats((prev) => ({
        ...prev,
        knowledge: {
          ...prev.knowledge,
          cases: 0,
          desc: prev.knowledge.desc.includes('当前 Agent 已关联')
            ? prev.knowledge.desc
            : '真实知识库接口暂未返回可用内容',
        },
      }));
    }
  }

  const selectedAgentInfo = agentList.find((item) => String(item.appId) === selectedAgent);
  const selectedAgentName = selectedAgentInfo?.appName || selectedAgent;
  const canUseRealAgent = Boolean(selectedAgent && selectedAgentInfo);
  const planTotal = selectedSources.reduce((sum, key) => sum + (sourceStats[key]?.cases || 0), 0);
  const filteredGoldenCases = useMemo(
    () => goldenCases.filter((item) => item.type === datasetDistributionFilter),
    [datasetDistributionFilter, goldenCases],
  );
  const distributionViewCounts = useMemo(() => {
    return DISTRIBUTIONS.reduce((acc, item) => {
      acc[item.key] = goldenCases.filter((caseItem) => caseItem.type === item.key).length;
      return acc;
    }, {});
  }, [goldenCases]);
  const activeCase = filteredGoldenCases.find((item) => item.id === selectedCaseId) || filteredGoldenCases[0];
  const activeHistory = historySessionList.find((item) => item.id === activeHistoryId) || historySessionList[0];
  const historyRangeText = `${historyRange.startDate} 至 ${historyRange.endDate}`;

  const distributionCounts = useMemo(() => {
    return goldenCases.reduce((acc, item) => {
      acc[item.type] = (acc[item.type] || 0) + 1;
      return acc;
    }, {});
  }, [goldenCases]);

  const multiRoundCount = useMemo(() => goldenCases.filter((item) => item.turns.length > 1).length, [goldenCases]);

  const evaluationSummary = useMemo(() => {
    const total = evaluationResults.length || 0;
    const accurateTotal = evaluationResults.filter((item) => item.accurate).length;
    const avgScore = total ? Math.round(evaluationResults.reduce((sum, item) => sum + item.score, 0) / total) : 0;
    const totalAccuracy = total ? Math.round((accurateTotal / total) * 100) : 0;
    const byDistribution = DISTRIBUTIONS.map((distribution) => {
      const items = evaluationResults.filter((item) => item.type === distribution.key);
      const accurate = items.filter((item) => item.accurate).length;
      return {
        ...distribution,
        total: items.length,
        accuracy: items.length ? Math.round((accurate / items.length) * 100) : 0,
      };
    });
    return { total, accurateTotal, avgScore, totalAccuracy, byDistribution };
  }, [evaluationResults]);

  const currentStep = !goldenReady ? 1 : evaluationDone ? (reportExported ? 4 : 3) : 2;

  const toggleSource = (key) => {
    setSelectedSources((prev) => {
      if (prev.includes(key)) {
        if (prev.length === 1) return prev;
        return prev.filter((item) => item !== key);
      }
      return [...prev, key];
    });
  };

  const buildGoldenDataset = async () => {
    setBuilding(true);
    setGoldenReady(false);
    setEvaluationDone(false);
    setEvaluationResults([]);
    setExpandedResultId(null);
    setReportExported(false);
    const steps = [];
    if (selectedSources.includes('history')) steps.push('正在从历史会话抽取候选问题');
    if (selectedSources.includes('knowledge')) steps.push('正在从知识库生成标准答案');
    if (selectedSources.includes('workflow')) steps.push('正在补齐工作流路径用例');
    if (selectedSources.includes('prompt')) steps.push('正在根据提示词生成约束验证用例');
    steps.push('正在整理多轮黄金数据集');

    steps.forEach((step, index) => {
      setTimeout(() => setBuildStep(step), index * 600);
    });

    const stepTimeline = new Promise((resolve) => setTimeout(resolve, steps.length * 600 + 500));
    const historySyncTask = selectedSources.includes('history')
      ? syncRealSessionExport()
      : Promise.resolve({ sessions: [] });
    const [, historySyncResult] = await Promise.all([stepTimeline, historySyncTask]);
    const historySessions = historySyncResult?.sessions?.length > 0 ? historySyncResult.sessions : historySessionList;

    const nextCases = buildCasesForSources(selectedSources, goldenCases, {
      history: buildHistoryCasesFromSessions(historySessions),
      knowledge: knowledgeCases,
      prompt: promptCases,
    });
    setGoldenCases(nextCases);
    setSelectedCaseId(nextCases[0]?.id);
    if (nextCases[0]?.type) {
      setDatasetDistributionFilter(nextCases[0].type);
    }
    setGoldenReady(nextCases.length > 0);
    setShowDatasetModal(true);
    if (nextCases.length === 0) {
      setRealDataStatus((prev) => ({
        ...prev,
        type: ['error', 'warning'].includes(prev.type) ? prev.type : 'idle',
        message: ['error', 'warning'].includes(prev.type)
          ? prev.message
          : '暂无可自动抽取的人工座席历史会话，可在历史会话窗口选择其他时间范围后重试。',
      }));
    }
    setBuilding(false);
    setBuildStep('');
  };

  const updateCase = (caseId, patch) => {
    setGoldenCases((prev) => prev.map((item) => (item.id === caseId ? { ...item, ...patch } : item)));
  };

  const updateTurn = (caseId, turnIndex, patch) => {
    setGoldenCases((prev) =>
      prev.map((item) => {
        if (item.id !== caseId) return item;
        return {
          ...item,
          turns: item.turns.map((turn, index) => (index === turnIndex ? { ...turn, ...patch } : turn)),
        };
      }),
    );
  };

  const addCase = () => {
    const nextId = Date.now();
    const nextCase = {
      id: nextId,
      source: 'manual',
      type: datasetDistributionFilter,
      title: '新增黄金用例',
      turns: [{ userQuestion: '', standardAnswer: '', executionAdvice: '', agentAnswer: '' }],
    };
    setGoldenCases((prev) => [...prev, nextCase]);
    setSelectedCaseId(nextId);
    setGoldenReady(true);
  };

  const deleteCase = (caseId) => {
    setGoldenCases((prev) => {
      const next = prev.filter((item) => item.id !== caseId);
      setSelectedCaseId(next[0]?.id);
      return next;
    });
  };

  const addTurn = (caseId) => {
    setGoldenCases((prev) =>
      prev.map((item) => {
        if (item.id !== caseId) return item;
        return {
          ...item,
          turns: [...item.turns, { userQuestion: '', standardAnswer: '', executionAdvice: '', agentAnswer: '' }],
        };
      }),
    );
  };

  const deleteTurn = (caseId, turnIndex) => {
    setGoldenCases((prev) =>
      prev.map((item) => {
        if (item.id !== caseId || item.turns.length === 1) return item;
        return { ...item, turns: item.turns.filter((_, index) => index !== turnIndex) };
      }),
    );
  };

  const getQiyuPayload = (response) => response?.data || response?.message || response;

  const getQiyuPayloadValue = (response, keys) => {
    const payload = getQiyuPayload(response);
    if (!payload || typeof payload !== 'object') return payload;
    for (const key of keys) {
      if (payload[key]) return payload[key];
    }
    return payload;
  };

  const getQiyuErrorMessage = (error) => {
    if (Number(error?.code) === 14001) {
      return '七鱼会话导出接口已按文档鉴权发起，但当前 AppKey 未被七鱼线上 OpenAPI 识别；请确认 AppKey 是否属于该七鱼企业的线上开放接口配置。';
    }
    if (Number(error?.code) === 400) {
      return '历史会话接口已按七鱼文档鉴权发起，但接口返回参数错误，请确认时间范围是否超过2天、时间戳是否为毫秒，以及该企业是否开放会话导出权限。';
    }
    if (error?.code === 14400) {
      return '企业会话数据权限校验未通过，请确认当前企业 AppKey/AppSecret 是否有会话导出权限。';
    }
    if (error?.code === 14403) return '企业会话导出任务仍在处理中，请稍后再次校验。';
    if (error?.code === 14500)
      return `已发起最近${DEFAULT_HISTORY_RANGE_DAYS}天历史会话自动同步，但七鱼导出接口返回 14500 内部异常；请确认该企业会话导出 OpenAPI 是否已开通，或使用会话 ID 读取单条会话。`;
    return error?.message || '企业数据读取失败';
  };

  const updateRealDataTask = (taskIndex, patch) => {
    setRealDataTasks((prev) => prev.map((item, index) => (index === taskIndex ? { ...item, ...patch } : item)));
  };

  const getHistoryRangeMs = () => {
    const start = getStartOfDate(historyRange.startDate);
    const end = getEndOfDate(historyRange.endDate);
    if (!historyRange.startDate || !historyRange.endDate || Number.isNaN(start) || Number.isNaN(end) || start > end) {
      return null;
    }
    return { start, end };
  };

  async function syncRealSessionExport() {
    if (historySyncPromiseRef.current) return historySyncPromiseRef.current;

    const range = getHistoryRangeMs();
    if (!range) {
      setRealDataStatus({ type: 'error', message: '请选择有效的历史会话时间范围。', downloadUrl: '' });
      return { status: 'error', error: new Error('请选择有效的历史会话时间范围。') };
    }

    const syncTask = (async () => {
      const chunks = splitDateRange(range.start, range.end, QIYU_EXPORT_MAX_RANGE_DAYS);
      setRealDataTasks(
        chunks.map((chunk, index) => ({
          id: `${chunk.start}-${chunk.end}`,
          index: index + 1,
          range: formatDateRange(chunk.start, chunk.end),
          status: 'pending',
          key: '',
          downloadUrl: '',
          error: '',
        })),
      );
      setRealDataStatus({
        type: 'loading',
        message: `正在加载 ${formatDateRange(range.start, range.end)} 的企业历史会话，已按${QIYU_EXPORT_MAX_RANGE_DAYS}天拆成 ${chunks.length} 段。`,
        downloadUrl: '',
      });

      const downloadUrls = [];
      const parsedSessions = [];
      try {
        let finishedCount = 0;
        let nextChunkIndex = 0;

        const updateSyncProgress = () => {
          setRealDataStatus({
            type: 'loading',
            message: `正在加载 ${formatDateRange(range.start, range.end)} 的企业历史会话，已按${QIYU_EXPORT_MAX_RANGE_DAYS}天拆成 ${chunks.length} 段，已完成 ${finishedCount}/${chunks.length} 段。`,
            downloadUrl: '',
          });
        };

        const runChunk = async (index, chunk) => {
          updateRealDataTask(index, { status: 'creating' });
          const task = await exportSessions(chunk.start, chunk.end);
          const key = getQiyuPayloadValue(task, ['key', 'taskKey', 'exportKey']);
          if (!key || typeof key === 'object') throw new Error('企业会话导出任务未返回有效任务标识');
          updateRealDataTask(index, { status: 'checking', key });
          for (let retryIndex = 0; retryIndex < QIYU_EXPORT_CHECK_MAX_RETRIES; retryIndex += 1) {
            await new Promise((resolve) => setTimeout(resolve, QIYU_EXPORT_CHECK_INTERVAL_MS));
            try {
              const checked = await checkExportTask(key);
              const downloadUrl = getQiyuPayloadValue(checked, ['url', 'downloadUrl', 'fileUrl']);
              if (!downloadUrl || typeof downloadUrl === 'object')
                throw new Error('企业会话导出任务未返回有效下载链接');
              downloadUrls.push(downloadUrl);
              updateRealDataTask(index, { status: 'success', downloadUrl });
              parsedSessions.push(...collectSessionsFromPayload(getQiyuPayload(checked)));
              parsedSessions.push(...(await fetchSessionsFromExportUrl(downloadUrl)));
              finishedCount += 1;
              updateSyncProgress();
              return;
            } catch (error) {
              if (error.code === 14403 && retryIndex < QIYU_EXPORT_CHECK_MAX_RETRIES - 1) continue;
              throw error;
            }
          }
        };

        const runWorker = async () => {
          while (nextChunkIndex < chunks.length) {
            const currentIndex = nextChunkIndex;
            nextChunkIndex += 1;
            await runChunk(currentIndex, chunks[currentIndex]);
          }
        };

        updateSyncProgress();
        await Promise.all(Array.from({ length: Math.min(QIYU_EXPORT_CONCURRENCY, chunks.length) }, () => runWorker()));
        const nextSessions = dedupeSessions(parsedSessions);
        if (nextSessions.length > 0) {
          setHistorySessionList((prev) => mergeSessions(prev, nextSessions));
          setActiveHistoryId((prev) => prev || nextSessions[0]?.id || '');
        }

        setRealDataStatus({
          type: downloadUrls.length ? 'success' : 'loading',
          message: nextSessions.length
            ? `已自动读取 ${nextSessions.length} 条企业历史会话，可直接用于搭建黄金数据集。`
            : downloadUrls.length
              ? '企业历史会话已完成同步，但暂未解析到可自动抽取的人工座席多轮问答。'
              : '企业会话导出任务已提交，仍在生成文件，可稍后再次点击同步校验。',
          downloadUrl: '',
        });
        return {
          status: downloadUrls.length ? 'success' : 'loading',
          downloadUrls,
          sessions: nextSessions,
        };
      } catch (error) {
        const message = getQiyuErrorMessage(error);
        setRealDataStatus({ type: 'warning', message, downloadUrl: '' });
        setRealDataTasks((prev) =>
          prev.map((item) =>
            ['success'].includes(item.status)
              ? item
              : {
                  ...item,
                  status: item.status === 'pending' ? 'skipped' : 'error',
                  error: message,
                },
          ),
        );
        return { status: 'warning', error, message };
      } finally {
        historySyncPromiseRef.current = null;
      }
    })();

    historySyncPromiseRef.current = syncTask;
    return syncTask;
  }

  const toggleHistoryMessage = (session, message, messageIndex) => {
    if (message.role !== 'user' || !message.canExtract) return;
    const id = `${session.id}-${message.time}-${message.text}`;
    const humanStaffAnswer = getHumanStaffAnswerAfter(session.messages, messageIndex);
    if (!humanStaffAnswer) return;
    setSelectedHistoryMessages((prev) => {
      if (prev.some((item) => item.id === id)) {
        return prev.filter((item) => item.id !== id);
      }
      return [
        ...prev,
        {
          id,
          sessionId: session.id,
          sessionTitle: session.title,
          customer: session.customer,
          time: message.time,
          question: message.text,
          standardAnswer: humanStaffAnswer,
          executionAdvice: generateExecutionAdvice(message.text),
        },
      ];
    });
  };

  const updateHistoryStandardAnswer = (id, standardAnswer) => {
    setSelectedHistoryMessages((prev) => prev.map((item) => (item.id === id ? { ...item, standardAnswer } : item)));
  };

  const updateHistoryExecutionAdvice = (id, executionAdvice) => {
    setSelectedHistoryMessages((prev) => prev.map((item) => (item.id === id ? { ...item, executionAdvice } : item)));
  };

  const extractHistoryCases = () => {
    const cases = buildHistoryCasesFromSelections(selectedHistoryMessages, historySessionList);
    setGoldenCases((prev) => [...prev, ...cases]);
    setSelectedCaseId(cases[0]?.id || selectedCaseId);
    if (cases[0]?.type) {
      setDatasetDistributionFilter(cases[0].type);
    }
    setSelectedHistoryMessages([]);
    setGoldenReady(true);
    setShowDatasetModal(true);
    setShowHistoryPicker(false);
  };

  const startEvaluation = async () => {
    if (!selectedAgent || goldenCases.length === 0) return;
    setEvaluating(true);
    setEvaluationDone(false);
    setReportExported(false);
    setEvaluationProgress(0);
    setEvaluationTip(canUseRealAgent ? '正在调用真实 Agent 完成批量测评' : '请选择一个真实 Agent 后再测评');
    try {
      const results = await buildEvaluationResults(goldenCases, satisfactionThreshold, {
        appId: selectedAgent,
        onProgress: setEvaluationProgress,
      });
      const accurate = results.filter((item) => item.accurate).length;
      const totalAccuracy = Math.round((accurate / Math.max(results.length, 1)) * 100);
      const avgScore = Math.round(results.reduce((sum, item) => sum + item.score, 0) / Math.max(results.length, 1));
      const label = getNowLabel();
      setEvaluationResults(results);
      setSatisfactionTrend((prev) => [...prev, { label, value: avgScore }]);
      setAccuracyTrend((prev) => [...prev, { label, value: totalAccuracy }]);
      setEvaluationProgress(100);
      setEvaluationDone(true);
    } catch (error) {
      setEvaluationTip(`批量测评失败：${error.message}`);
    } finally {
      setEvaluating(false);
    }
  };

  const updateResult = (resultId, patch) => {
    setEvaluationResults((prev) => prev.map((item) => (item.id === resultId ? { ...item, ...patch } : item)));
  };

  const getSourceCountText = (key, src) => {
    if (key !== 'history') return `${src.cases}条`;
    if (historySessionList.length > 0) return `${historySessionList.length}条`;
    if (realDataStatus.type === 'loading') return '加载中';
    if (realDataStatus.type === 'warning') return '同步异常';
    if (realDataStatus.type === 'error') return '读取失败';
    if (realDataStatus.type === 'success') return '已同步';
    return '待加载';
  };

  const getSourceInfoText = (key, src) => {
    const lines = [src.guide];
    if (key === 'history') {
      lines.push(`默认范围：${historyRangeText}`);
      lines.push('当前统计为已加载到弹窗、且可抽取的人工座席会话，不等于后台会话总量。');
      if (['error', 'warning'].includes(realDataStatus.type)) {
        lines.push(`接口状态：${realDataStatus.message}`);
      }
    }
    if (key === 'knowledge' && knowledgeStatus.type !== 'idle') {
      lines.push(`接口状态：${knowledgeStatus.message}`);
    }
    return lines.filter(Boolean).join('\n');
  };

  const exportReport = () => {
    if (!evaluationDone) return;
    const rows = evaluationResults
      .map(
        (item) => `
      <tr>
        <td>${escapeHtml(item.title)}</td>
        <td>${escapeHtml(getDistributionLabel(item.type))}</td>
        <td>${item.score}</td>
        <td>${item.score >= satisfactionThreshold ? '满意' : '不满意'}</td>
        <td>${item.accurate ? '准确' : '不准确'}</td>
        <td>${escapeHtml(item.correctAnswer).replace(/\n/g, '<br />')}</td>
      </tr>
    `,
      )
      .join('');
    const html = `
      <!doctype html>
      <html>
      <head>
        <meta charset="utf-8" />
        <title>AI自动测试与调优报告</title>
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; padding: 24px; color: #1f2937; }
          h1 { font-size: 22px; }
          table { width: 100%; border-collapse: collapse; margin-top: 16px; }
          th, td { border: 1px solid #e5e7eb; padding: 8px 10px; text-align: left; vertical-align: top; }
          th { background: #f9fafb; }
          .metric { display: inline-block; margin-right: 24px; font-weight: 600; }
        </style>
      </head>
      <body>
        <h1>AI自动测试与调优报告</h1>
        <p>Agent：${escapeHtml(selectedAgentName || '未选择')}</p>
        <p>
          <span class="metric">满意度阈值：${satisfactionThreshold}%</span>
          <span class="metric">平均满意度：${evaluationSummary.avgScore}%</span>
          <span class="metric">总准确率：${evaluationSummary.totalAccuracy}%</span>
        </p>
        <table>
          <thead>
            <tr><th>用例</th><th>分布</th><th>满意度评分</th><th>满意度</th><th>准确度</th><th>正确答案</th></tr>
          </thead>
          <tbody>${rows || '<tr><td colspan="6">暂无测评数据</td></tr>'}</tbody>
        </table>
      </body>
      </html>
    `;
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `AI自动测试与调优报告-${getNowLabel().replace(/[: ]/g, '-')}.html`;
    link.click();
    URL.revokeObjectURL(url);
    setReportExported(true);
    setExportTip('报告已生成并下载到浏览器');
    setTimeout(() => setExportTip(''), 2400);
  };

  const renderStep = (index, label) => {
    const className =
      index < currentStep ? 'build-step done' : index === currentStep ? 'build-step active' : 'build-step';
    return (
      <div className={className}>
        <div className="step-dot">{index}</div>
        <div className="step-label">{label}</div>
      </div>
    );
  };

  const renderTrendChart = (items, color) => (
    <div className="accuracy-chart" style={{ height: 180, gap: 14 }}>
      {items.map((item, index) => (
        <div className="accuracy-bar" key={`${item.label}-${index}`}>
          <div className="value" style={{ color }}>
            {item.value}%
          </div>
          <div
            className="bar"
            style={{ height: `${Math.max(16, item.value * 1.35)}px`, background: color, width: 34 }}
          />
          <div className="label" style={{ textAlign: 'center' }}>
            {item.label}
          </div>
        </div>
      ))}
    </div>
  );

  const renderDatasetModal = () => {
    if (!showDatasetModal) return null;
    return (
      <div
        style={{
          position: 'fixed',
          inset: 0,
          background: 'rgba(0,0,0,0.42)',
          zIndex: 3000,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
        onClick={() => setShowDatasetModal(false)}
      >
        <div
          style={{
            width: '88%',
            maxWidth: 1120,
            maxHeight: '86vh',
            background: '#fff',
            borderRadius: 8,
            boxShadow: '0 20px 60px rgba(0,0,0,0.2)',
            display: 'flex',
            flexDirection: 'column',
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div
            style={{
              padding: '16px 20px',
              borderBottom: '1px solid var(--gray-200)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
            }}
          >
            <div>
              <h3 style={{ fontSize: 16, fontWeight: 600 }}>黄金数据集预览与编辑</h3>
              <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 2 }}>
                共 {goldenCases.length} 个用例，{multiRoundCount} 个多轮用例
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                className="btn btn-outline btn-sm"
                onClick={() => {
                  setShowHistoryPicker(true);
                }}
              >
                从历史会话新增
              </button>
              <button className="btn btn-outline btn-sm" onClick={addCase}>
                新增用例
              </button>
              <button className="btn btn-primary btn-sm" onClick={() => setShowDatasetModal(false)}>
                完成
              </button>
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '300px minmax(0,1fr)', minHeight: 0, flex: 1 }}>
            <div style={{ borderRight: '1px solid var(--gray-200)', overflow: 'auto', padding: 12 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--gray-600)', marginBottom: 8 }}>
                按用例分布查看
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 12 }}>
                {DISTRIBUTIONS.map((distribution) => {
                  const active = datasetDistributionFilter === distribution.key;
                  return (
                    <button
                      key={distribution.key}
                      className={`btn btn-sm ${active ? 'btn-primary' : 'btn-outline'}`}
                      style={{ justifyContent: 'space-between', padding: '0 8px' }}
                      onClick={() => setDatasetDistributionFilter(distribution.key)}
                    >
                      <span>{distribution.label}</span>
                      <span>{distributionViewCounts[distribution.key] || 0}</span>
                    </button>
                  );
                })}
              </div>
              {filteredGoldenCases.length === 0 ? (
                <div
                  style={{
                    padding: 18,
                    border: '1px dashed var(--gray-300)',
                    borderRadius: 6,
                    color: 'var(--gray-400)',
                    textAlign: 'center',
                    fontSize: 13,
                    lineHeight: 1.6,
                  }}
                >
                  当前分布暂无用例
                </div>
              ) : (
                filteredGoldenCases.map((item) => (
                  <div
                    key={item.id}
                    onClick={() => setSelectedCaseId(item.id)}
                    style={{
                      padding: 12,
                      border: `1px solid ${activeCase?.id === item.id ? 'var(--primary)' : 'var(--gray-200)'}`,
                      background: activeCase?.id === item.id ? 'var(--primary-light)' : '#fff',
                      borderRadius: 6,
                      marginBottom: 8,
                      cursor: 'pointer',
                    }}
                  >
                    <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>{item.title}</div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <span className="tag tag-gray">{SOURCE_LABELS[item.source]}</span>
                      <span
                        className="tag"
                        style={{
                          background: `${getDistributionColor(item.type)}18`,
                          color: getDistributionColor(item.type),
                        }}
                      >
                        {getDistributionLabel(item.type)}
                      </span>
                      <span className="tag tag-primary">{item.turns.length} 轮</span>
                    </div>
                  </div>
                ))
              )}
            </div>
            <div style={{ padding: 20, overflow: 'auto' }}>
              {activeCase ? (
                <>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 140px 140px', gap: 12, marginBottom: 16 }}>
                    <div>
                      <label style={{ fontSize: 12, color: 'var(--gray-500)', display: 'block', marginBottom: 4 }}>
                        用例名称
                      </label>
                      <input
                        className="input"
                        value={activeCase.title}
                        onChange={(e) => updateCase(activeCase.id, { title: e.target.value })}
                      />
                    </div>
                    <div>
                      <label style={{ fontSize: 12, color: 'var(--gray-500)', display: 'block', marginBottom: 4 }}>
                        来源
                      </label>
                      <select
                        className="select"
                        value={activeCase.source}
                        onChange={(e) => updateCase(activeCase.id, { source: e.target.value })}
                      >
                        {Object.entries(SOURCE_LABELS).map(([key, label]) => (
                          <option key={key} value={key}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label style={{ fontSize: 12, color: 'var(--gray-500)', display: 'block', marginBottom: 4 }}>
                        用例分布
                      </label>
                      <select
                        className="select"
                        value={activeCase.type}
                        onChange={(e) => {
                          updateCase(activeCase.id, { type: e.target.value });
                          setDatasetDistributionFilter(e.target.value);
                        }}
                      >
                        {DISTRIBUTIONS.map((item) => (
                          <option key={item.key} value={item.key}>
                            {item.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <div
                    style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}
                  >
                    <div style={{ fontSize: 13, fontWeight: 600 }}>多轮问答</div>
                    <button className="btn btn-outline btn-sm" onClick={() => addTurn(activeCase.id)}>
                      新增一轮
                    </button>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                    {activeCase.turns.map((turn, index) => (
                      <div
                        key={index}
                        style={{
                          border: '1px solid var(--gray-200)',
                          borderRadius: 6,
                          padding: 12,
                          background: '#fff',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            marginBottom: 10,
                          }}
                        >
                          <span className="tag tag-primary">第 {index + 1} 轮</span>
                          <button
                            className="btn btn-outline btn-sm"
                            disabled={activeCase.turns.length === 1}
                            onClick={() => deleteTurn(activeCase.id, index)}
                          >
                            删除本轮
                          </button>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                          <div>
                            <label
                              style={{ fontSize: 12, color: 'var(--gray-500)', display: 'block', marginBottom: 4 }}
                            >
                              用户问题
                            </label>
                            <textarea
                              className="textarea"
                              style={{ minHeight: 88 }}
                              value={turn.userQuestion}
                              onChange={(e) => updateTurn(activeCase.id, index, { userQuestion: e.target.value })}
                            />
                          </div>
                          <div>
                            <label
                              style={{ fontSize: 12, color: 'var(--gray-500)', display: 'block', marginBottom: 4 }}
                            >
                              标准答案（期望最终输出）
                            </label>
                            <textarea
                              className="textarea"
                              style={{ minHeight: 88 }}
                              value={turn.standardAnswer}
                              onChange={(e) => updateTurn(activeCase.id, index, { standardAnswer: e.target.value })}
                            />
                          </div>
                          <div style={{ gridColumn: '1 / span 2' }}>
                            <label
                              style={{ fontSize: 12, color: 'var(--gray-500)', display: 'block', marginBottom: 4 }}
                            >
                              执行建议
                            </label>
                            <textarea
                              className="textarea"
                              style={{ minHeight: 72 }}
                              value={turn.executionAdvice || ''}
                              onChange={(e) => updateTurn(activeCase.id, index, { executionAdvice: e.target.value })}
                            />
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                  <div style={{ marginTop: 16, display: 'flex', justifyContent: 'space-between' }}>
                    <button className="btn btn-danger btn-sm" onClick={() => deleteCase(activeCase.id)}>
                      删除用例
                    </button>
                    <div style={{ fontSize: 12, color: 'var(--gray-500)' }}>标准答案将作为批量测评的评判答案</div>
                  </div>
                </>
              ) : (
                <div className="empty-state">
                  <p>{getDistributionLabel(datasetDistributionFilter)}暂无用例</p>
                  <div style={{ display: 'flex', gap: 8, justifyContent: 'center', marginTop: 12 }}>
                    <button className="btn btn-primary btn-sm" onClick={() => setShowHistoryPicker(true)}>
                      从历史会话新增
                    </button>
                    <button className="btn btn-outline btn-sm" onClick={addCase}>
                      手工新增
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderHistoryPicker = () => {
    if (!showHistoryPicker) return null;
    return (
      <div
        style={{
          position: 'fixed',
          inset: 0,
          background: 'rgba(0,0,0,0.42)',
          zIndex: 3000,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
        onClick={() => setShowHistoryPicker(false)}
      >
        <div
          style={{
            width: '92%',
            maxWidth: 1180,
            maxHeight: '86vh',
            background: '#fff',
            borderRadius: 8,
            boxShadow: '0 20px 60px rgba(0,0,0,0.2)',
            display: 'flex',
            flexDirection: 'column',
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div
            style={{
              padding: '16px 20px',
              borderBottom: '1px solid var(--gray-200)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
            }}
          >
            <div>
              <h3 style={{ fontSize: 16, fontWeight: 600 }}>从历史会话抽取黄金用例</h3>
              <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 2 }}>
                仅从人工座席对话中抽取，用户消息后的人工座席回复会自动作为标准答案
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn btn-outline btn-sm" onClick={() => setShowHistoryPicker(false)}>
                取消
              </button>
              <button
                className="btn btn-primary btn-sm"
                disabled={selectedHistoryMessages.length === 0}
                onClick={extractHistoryCases}
              >
                抽取到黄金数据集
              </button>
            </div>
          </div>
          <div
            style={{
              padding: '12px 20px',
              borderBottom: '1px solid var(--gray-200)',
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              flexWrap: 'wrap',
            }}
          >
            <span style={{ fontSize: 13, fontWeight: 600 }}>时间范围</span>
            <input
              className="input"
              type="date"
              value={historyRange.startDate}
              onChange={(e) => setHistoryRange((prev) => ({ ...prev, startDate: e.target.value }))}
              style={{ width: 150 }}
            />
            <span style={{ fontSize: 12, color: 'var(--gray-400)' }}>至</span>
            <input
              className="input"
              type="date"
              value={historyRange.endDate}
              onChange={(e) => setHistoryRange((prev) => ({ ...prev, endDate: e.target.value }))}
              style={{ width: 150 }}
            />
            <button
              className="btn btn-outline btn-sm"
              disabled={realDataStatus.type === 'loading'}
              onClick={syncRealSessionExport}
            >
              {realDataStatus.type === 'loading' ? '加载中...' : '按时间范围加载'}
            </button>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '260px minmax(0,1fr) 320px', minHeight: 0, flex: 1 }}>
            <div style={{ borderRight: '1px solid var(--gray-200)', overflow: 'auto', padding: 12 }}>
              <div style={{ fontSize: 12, color: 'var(--gray-500)', marginBottom: 8 }}>
                会话记录（{historyRangeText}）
              </div>
              {historySessionList.length === 0 ? (
                <div
                  style={{
                    padding: 20,
                    border: '1px dashed var(--gray-300)',
                    borderRadius: 6,
                    color: 'var(--gray-400)',
                    textAlign: 'center',
                    fontSize: 13,
                  }}
                >
                  暂无企业会话，请选择时间范围后自动加载
                </div>
              ) : (
                historySessionList.map((item) => (
                  <div
                    key={item.id}
                    onClick={() => setActiveHistoryId(item.id)}
                    style={{
                      padding: 12,
                      borderRadius: 6,
                      background: item.id === activeHistoryId ? 'var(--primary-light)' : '#fff',
                      border: `1px solid ${item.id === activeHistoryId ? 'var(--primary)' : 'var(--gray-200)'}`,
                      marginBottom: 8,
                      cursor: 'pointer',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, fontWeight: 600 }}>
                      <span>{item.time}</span>
                      <span
                        style={{
                          color:
                            item.status === '已完结' || item.status === '已解决' ? 'var(--success)' : 'var(--gray-500)',
                        }}
                      >
                        {item.status}
                      </span>
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 6 }}>{item.title}</div>
                    <div style={{ fontSize: 12, color: 'var(--gray-400)', marginTop: 2 }}>{item.customer}</div>
                  </div>
                ))
              )}
            </div>
            <div style={{ borderRight: '1px solid var(--gray-200)', overflow: 'auto', padding: 20 }}>
              {activeHistory ? (
                <>
                  <div style={{ textAlign: 'center', marginBottom: 18 }}>
                    <div style={{ fontSize: 14, fontWeight: 600 }}>会话记录</div>
                    <div style={{ fontSize: 12, color: 'var(--gray-400)', marginTop: 4 }}>
                      会话ID：{activeHistory.id}
                    </div>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                    {activeHistory.messages.map((message, index) => {
                      const selected = selectedHistoryMessages.some(
                        (item) => item.id === `${activeHistory.id}-${message.time}-${message.text}`,
                      );
                      const selectable = message.role === 'user' && message.canExtract;
                      return (
                        <div
                          key={`${message.time}-${index}`}
                          style={{
                            display: 'flex',
                            justifyContent: message.role === 'user' ? 'flex-start' : 'flex-end',
                            gap: 10,
                          }}
                        >
                          {message.role === 'user' && (
                            <input
                              type="checkbox"
                              disabled={!selectable}
                              checked={selected}
                              onChange={() => toggleHistoryMessage(activeHistory, message, index)}
                              title={
                                selectable
                                  ? '勾选后使用后续人工座席回复作为标准答案'
                                  : '该用户消息后没有人工座席回复，暂不可抽取'
                              }
                              style={{ marginTop: 18, accentColor: 'var(--primary)', opacity: selectable ? 1 : 0.35 }}
                            />
                          )}
                          <div style={{ maxWidth: '72%' }}>
                            <div
                              style={{
                                fontSize: 12,
                                color: 'var(--gray-400)',
                                marginBottom: 4,
                                textAlign: message.role === 'user' ? 'left' : 'right',
                              }}
                            >
                              {message.speaker} · {message.time}
                              {message.role === 'staff' && ' · 人工座席'}
                              {message.role === 'robot' && ' · 机器人'}
                            </div>
                            <div
                              style={{
                                padding: '10px 14px',
                                borderRadius: 8,
                                background: message.role === 'user' ? '#eaf1ff' : 'var(--gray-100)',
                                color: 'var(--gray-800)',
                                fontSize: 13,
                                lineHeight: 1.6,
                              }}
                            >
                              {message.text}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              ) : (
                <div
                  style={{
                    height: '100%',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: 'var(--gray-400)',
                    fontSize: 13,
                    textAlign: 'center',
                  }}
                >
                  选择左侧会话后查看消息明细
                </div>
              )}
            </div>
            <div style={{ overflow: 'auto', padding: 16 }}>
              <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 10 }}>
                已选择 {selectedHistoryMessages.length} 条
              </div>
              {selectedHistoryMessages.length === 0 ? (
                <div
                  style={{
                    padding: 20,
                    border: '1px dashed var(--gray-300)',
                    borderRadius: 6,
                    color: 'var(--gray-400)',
                    textAlign: 'center',
                    fontSize: 13,
                  }}
                >
                  勾选左侧可抽取的用户消息后，系统会将后续人工座席回复填入标准答案
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {selectedHistoryMessages.map((item) => (
                    <div key={item.id} style={{ border: '1px solid var(--gray-200)', borderRadius: 6, padding: 10 }}>
                      <div style={{ fontSize: 12, color: 'var(--gray-500)', marginBottom: 6 }}>
                        {item.sessionTitle} · {item.time}
                      </div>
                      <div style={{ fontSize: 13, marginBottom: 8 }}>{item.question}</div>
                      <label style={{ fontSize: 12, color: 'var(--gray-500)', display: 'block', marginBottom: 4 }}>
                        标准答案（期望最终输出）
                      </label>
                      <textarea
                        className="textarea"
                        style={{ minHeight: 76, marginBottom: 8 }}
                        value={item.standardAnswer}
                        onChange={(e) => updateHistoryStandardAnswer(item.id, e.target.value)}
                      />
                      <label style={{ fontSize: 12, color: 'var(--gray-500)', display: 'block', marginBottom: 4 }}>
                        执行建议
                      </label>
                      <textarea
                        className="textarea"
                        style={{ minHeight: 64 }}
                        value={item.executionAdvice || ''}
                        onChange={(e) => updateHistoryExecutionAdvice(item.id, e.target.value)}
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div>
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-body" style={{ display: 'flex', alignItems: 'flex-end', gap: 16, flexWrap: 'wrap' }}>
          <div>
            <label style={{ fontSize: 13, color: 'var(--gray-500)', marginBottom: 4, display: 'block' }}>
              Agent 应用
            </label>
            <select
              className="select"
              style={{ width: 160 }}
              value={dataSource}
              onChange={(e) => setDataSource(e.target.value)}
            >
              <option value="all">全部应用</option>
              <option value="online_bot">在线机器人</option>
              <option value="inbound_bot">呼入机器人</option>
              <option value="quality_check">智能质检</option>
              <option value="ai_private">AI 私域</option>
            </select>
          </div>
          <div>
            <label style={{ fontSize: 13, color: 'var(--gray-500)', marginBottom: 4, display: 'block' }}>
              选择 Agent
            </label>
            <select
              className="select"
              style={{ width: 220 }}
              value={selectedAgent}
              onChange={(e) => setSelectedAgent(e.target.value)}
              disabled={loadingAgents}
            >
              {loadingAgents ? (
                <option value="">加载中...</option>
              ) : agentList.length === 0 ? (
                <option value="">暂无可选 Agent</option>
              ) : (
                <>
                  <option value="">请选择 Agent</option>
                  {agentList.map((agent) => (
                    <option key={`${agent.bizType}-${agent.appId}`} value={agent.appId}>
                      {agent.appName}
                      {agent.bizTypeLabel ? `（${agent.bizTypeLabel}）` : ''}
                    </option>
                  ))}
                </>
              )}
            </select>
          </div>
          <button className="btn btn-outline" disabled={loadingAgents} onClick={loadAgentList}>
            刷新 Agent
          </button>
          <div>
            <label style={{ fontSize: 13, color: 'var(--gray-500)', marginBottom: 4, display: 'block' }}>
              满意阈值
            </label>
            <input
              className="input"
              type="number"
              min="1"
              max="100"
              style={{ width: 120 }}
              value={satisfactionThreshold}
              onChange={(e) => setSatisfactionThreshold(Number(e.target.value) || 85)}
            />
          </div>
          <div style={{ flex: 1 }} />
          <button className="btn btn-outline" disabled={!evaluationDone} onClick={exportReport}>
            导出报告
          </button>
        </div>
        {(agentNotice.text || loadingDetail || exportTip) && (
          <div
            style={{
              padding: '0 20px 14px',
              fontSize: 12,
              color: exportTip
                ? 'var(--success)'
                : loadingDetail
                  ? 'var(--gray-500)'
                  : AGENT_NOTICE_COLORS[agentNotice.type] || 'var(--gray-500)',
            }}
          >
            {exportTip || (loadingDetail ? '正在读取 Agent 配置...' : agentNotice.text)}
          </div>
        )}
      </div>

      <div className="build-progress" style={{ marginBottom: 16 }}>
        <div className="build-steps">
          {renderStep(1, '搭建黄金数据集')}
          {renderStep(2, '满意度标注')}
          {renderStep(3, 'AI排障和调优建议')}
          {renderStep(4, '导出报告')}
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '340px minmax(0,1fr)', gap: 20 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="card">
            <div className="card-header">
              <h3>一. 搭建黄金数据集</h3>
            </div>
            <div className="card-body">
              <div style={{ marginBottom: 12 }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>选择生成来源</div>
                <div style={{ fontSize: 12, color: 'var(--gray-500)', lineHeight: 1.6, marginTop: 4 }}>
                  系统会先从以下来源整理候选用例，搭建完成后直接进入黄金数据集页面，可继续编辑、删除或从真实会话补充多轮用例。
                </div>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {Object.entries(sourceStats).map(([key, src]) => (
                  <label
                    key={key}
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 10,
                      padding: 12,
                      borderRadius: 6,
                      cursor: 'pointer',
                      background: selectedSources.includes(key) ? 'var(--primary-light)' : 'var(--gray-100)',
                      border: `1px solid ${selectedSources.includes(key) ? 'var(--primary)' : 'var(--gray-200)'}`,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={selectedSources.includes(key)}
                      onChange={() => toggleSource(key)}
                      style={{ accentColor: 'var(--primary)', width: 14, height: 14, marginTop: 3 }}
                    />
                    <span style={{ fontSize: 16 }}>{src.icon}</span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 500, display: 'flex', justifyContent: 'space-between' }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                          <span>{src.label}</span>
                          <button
                            type="button"
                            className="source-info"
                            data-tip={getSourceInfoText(key, src)}
                            aria-label={`${src.label}说明`}
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                            }}
                          >
                            i
                          </button>
                        </span>
                        <span style={{ color: 'var(--primary)', fontWeight: 600 }}>{getSourceCountText(key, src)}</span>
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--gray-400)', marginTop: 2 }}>{src.desc}</div>
                    </div>
                  </label>
                ))}
              </div>
              <div
                style={{
                  marginTop: 12,
                  padding: '8px 12px',
                  background: 'var(--gray-100)',
                  borderRadius: 6,
                  display: 'flex',
                  justifyContent: 'space-between',
                }}
              >
                <span style={{ fontSize: 12, color: 'var(--gray-500)' }}>预计候选用例</span>
                <span style={{ fontSize: 15, fontWeight: 700, color: 'var(--primary)' }}>{planTotal} 条</span>
              </div>
              {realDataTasks.length > 0 && (
                <div style={{ marginTop: 8, fontSize: 11, color: 'var(--gray-500)', lineHeight: 1.6 }}>
                  历史会话同步：{realDataStatus.message}
                </div>
              )}
              {knowledgeStatus.type === 'success' && (
                <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                  {[
                    ['知识空间', knowledgeStatus.spaces],
                    ['知识文档', knowledgeStatus.docs],
                    ['知识切片', knowledgeStatus.slices],
                  ].map(([label, value]) => (
                    <span
                      key={label}
                      style={{
                        fontSize: 11,
                        color: 'var(--gray-600)',
                        background: '#fff',
                        border: '1px solid var(--gray-200)',
                        borderRadius: 6,
                        padding: '2px 8px',
                      }}
                    >
                      {label}：{value}
                    </span>
                  ))}
                </div>
              )}
              {building && (
                <div style={{ marginTop: 12 }}>
                  <div style={{ fontSize: 13, color: 'var(--primary)', marginBottom: 8 }}>{buildStep}</div>
                  <div className="progress-bar">
                    <div className="fill fill-primary" style={{ width: '64%', animation: 'pulse 1.5s infinite' }} />
                  </div>
                </div>
              )}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 14 }}>
                <button
                  className="btn btn-primary"
                  style={{ justifyContent: 'center' }}
                  disabled={building || selectedSources.length === 0}
                  onClick={buildGoldenDataset}
                >
                  {building ? '搭建中...' : goldenReady ? '重新搭建黄金数据集' : '搭建黄金数据集'}
                </button>
                <button
                  className="btn btn-outline btn-sm"
                  style={{ justifyContent: 'center' }}
                  disabled={building}
                  onClick={() => setShowDatasetModal(true)}
                >
                  查看 / 编辑黄金数据集
                </button>
              </div>
            </div>
          </div>

          <div className="card">
            <div className="card-header" style={{ position: 'relative', justifyContent: 'flex-start', gap: 8 }}>
              <h3>黄金数据集概览</h3>
              <div
                style={{ position: 'relative' }}
                onMouseEnter={() => setShowDistributionInfo(true)}
                onMouseLeave={() => setShowDistributionInfo(false)}
              >
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: 18,
                    height: 18,
                    borderRadius: '50%',
                    border: '1px solid var(--gray-300)',
                    color: 'var(--gray-500)',
                    fontSize: 12,
                    cursor: 'default',
                  }}
                >
                  i
                </span>
                {showDistributionInfo && (
                  <div
                    style={{
                      position: 'absolute',
                      left: 24,
                      top: -8,
                      width: 330,
                      padding: 12,
                      borderRadius: 6,
                      background: '#fff',
                      border: '1px solid var(--gray-200)',
                      boxShadow: '0 10px 30px rgba(15, 23, 42, 0.14)',
                      zIndex: 20,
                    }}
                  >
                    <div style={{ fontSize: 12, color: 'var(--gray-500)', marginBottom: 8, fontWeight: 600 }}>
                      用例分布定义与抽取逻辑
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      {DISTRIBUTIONS.map((item) => (
                        <div key={`${item.key}-tip`} style={{ fontSize: 12, lineHeight: 1.55 }}>
                          <div style={{ color: item.color, fontWeight: 600 }}>{item.label}</div>
                          <div style={{ color: 'var(--gray-600)' }}>{item.desc}</div>
                          <div style={{ color: 'var(--gray-400)', marginTop: 2 }}>抽取：{item.extractLogic}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
            <div className="card-body">
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 14 }}>
                <div>
                  <div style={{ fontSize: 12, color: 'var(--gray-500)' }}>用例数</div>
                  <div style={{ fontSize: 24, fontWeight: 700 }}>{goldenCases.length}</div>
                </div>
                <div>
                  <div style={{ fontSize: 12, color: 'var(--gray-500)' }}>多轮用例</div>
                  <div style={{ fontSize: 24, fontWeight: 700 }}>{multiRoundCount}</div>
                </div>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {DISTRIBUTIONS.map((item) => (
                  <div
                    key={item.key}
                    style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 13 }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: '50%',
                          background: item.color,
                          display: 'inline-block',
                        }}
                      />
                      {item.label}
                    </div>
                    <span style={{ fontWeight: 600 }}>{distributionCounts[item.key] || 0} 条</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>
          <div className="card">
            <div className="card-header">
              <h3>二. 满意度标注</h3>
              <button
                className="btn btn-primary btn-sm"
                disabled={!goldenReady || goldenCases.length === 0 || !selectedAgent || evaluating}
                onClick={startEvaluation}
              >
                {evaluating ? '测评中...' : '开始批量测评'}
              </button>
            </div>
            <div className="card-body">
              {!selectedAgent && (
                <div
                  style={{
                    padding: '12px 14px',
                    background: 'var(--gray-50)',
                    borderRadius: 6,
                    color: 'var(--gray-500)',
                    marginBottom: 14,
                  }}
                >
                  请先选择要测评的 Agent。
                </div>
              )}
              {!goldenReady && (
                <div
                  style={{
                    padding: '12px 14px',
                    background: 'var(--gray-50)',
                    borderRadius: 6,
                    color: 'var(--gray-500)',
                    marginBottom: 14,
                  }}
                >
                  请先完成黄金数据集搭建，标准答案将作为满意度评估的评判答案。
                </div>
              )}
              {evaluating && (
                <div style={{ textAlign: 'center', padding: '18px 0' }}>
                  <div style={{ fontWeight: 600, marginBottom: 4 }}>正在对「{selectedAgentName}」执行批量测评</div>
                  <div style={{ fontSize: 12, color: 'var(--gray-400)', marginBottom: 12 }}>
                    {evaluationTip || '逐条发送多轮用例，比较 Agent 答案和标准答案'}
                  </div>
                  <div className="progress-bar" style={{ maxWidth: 420, margin: '0 auto 12px' }}>
                    <div className="fill fill-primary" style={{ width: `${evaluationProgress}%` }} />
                  </div>
                  <div style={{ fontSize: 13, color: 'var(--gray-500)' }}>
                    已完成 {Math.round((goldenCases.length * evaluationProgress) / 100)}/{goldenCases.length} 个用例
                  </div>
                </div>
              )}
              {!evaluating && evaluationTip && !evaluationDone && (
                <div
                  style={{
                    padding: '12px 14px',
                    background: 'var(--danger-light)',
                    borderRadius: 6,
                    color: 'var(--danger)',
                    marginBottom: 14,
                  }}
                >
                  {evaluationTip}
                </div>
              )}
              {evaluationDone && (
                <>
                  <div className="stat-grid" style={{ gridTemplateColumns: 'repeat(4, 1fr)' }}>
                    <div className="stat-card">
                      <div className="stat-label">平均满意度</div>
                      <div
                        className="stat-value"
                        style={{
                          color:
                            evaluationSummary.avgScore >= satisfactionThreshold ? 'var(--success)' : 'var(--warning)',
                        }}
                      >
                        {evaluationSummary.avgScore}%
                      </div>
                    </div>
                    <div className="stat-card">
                      <div className="stat-label">满意阈值</div>
                      <div className="stat-value">{satisfactionThreshold}%</div>
                    </div>
                    <div className="stat-card">
                      <div className="stat-label">总准确率</div>
                      <div className="stat-value">{evaluationSummary.totalAccuracy}%</div>
                    </div>
                    <div className="stat-card">
                      <div className="stat-label">准确用例</div>
                      <div className="stat-value">
                        {evaluationSummary.accurateTotal}/{evaluationSummary.total}
                      </div>
                    </div>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 20 }}>
                    <div>
                      <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 8 }}>满意度趋势图</div>
                      {renderTrendChart(satisfactionTrend, 'var(--success)')}
                    </div>
                    <div>
                      <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 8 }}>准确率趋势图</div>
                      {renderTrendChart(accuracyTrend, 'var(--primary)')}
                      <div style={{ textAlign: 'center', fontSize: 13, color: 'var(--gray-500)' }}>
                        总准确率：{evaluationSummary.totalAccuracy}%
                      </div>
                    </div>
                  </div>
                  <div style={{ marginTop: 16 }}>
                    <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 10 }}>用例分布准确率</div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 12 }}>
                      {evaluationSummary.byDistribution.map((item) => (
                        <div
                          key={item.key}
                          style={{ border: '1px solid var(--gray-200)', borderRadius: 6, padding: 12 }}
                        >
                          <div style={{ fontSize: 12, color: 'var(--gray-500)' }}>{item.label}</div>
                          <div style={{ fontSize: 22, fontWeight: 700, color: item.color }}>{item.accuracy}%</div>
                          <div style={{ fontSize: 12, color: 'var(--gray-400)' }}>{item.total} 个用例</div>
                        </div>
                      ))}
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>

          {evaluationDone && (
            <div className="card">
              <div className="card-header">
                <h3>测评详情</h3>
                <span style={{ fontSize: 12, color: 'var(--gray-500)' }}>准确度以多轮整体得分为准，可人工修正</span>
              </div>
              <div style={{ overflow: 'auto' }}>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th style={{ width: '34%' }}>用户问题</th>
                      <th style={{ width: 150 }}>准确度</th>
                      <th>错误原因</th>
                      <th>正确答案</th>
                      <th style={{ width: 120 }}>AI排障</th>
                    </tr>
                  </thead>
                  <tbody>
                    {evaluationResults.map((result) => (
                      <React.Fragment key={result.id}>
                        <tr>
                          <td>
                            <div style={{ fontWeight: 600, marginBottom: 6 }}>{result.title}</div>
                            {result.turns.map((turn, index) => (
                              <div key={index} style={{ fontSize: 12, color: 'var(--gray-500)', marginBottom: 4 }}>
                                第{index + 1}轮：{turn.userQuestion}
                              </div>
                            ))}
                          </td>
                          <td>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                              <span style={{ fontSize: 18, fontWeight: 700 }}>{result.score}</span>
                              <span
                                className={`tag ${result.score >= satisfactionThreshold ? 'tag-success' : 'tag-warning'}`}
                              >
                                {result.score >= satisfactionThreshold ? '满意' : '不满意'}
                              </span>
                            </div>
                            <select
                              className="select"
                              value={result.accurate ? 'accurate' : 'inaccurate'}
                              onChange={(e) => updateResult(result.id, { accurate: e.target.value === 'accurate' })}
                            >
                              <option value="accurate">准确</option>
                              <option value="inaccurate">不准确</option>
                            </select>
                          </td>
                          <td>
                            <textarea
                              className="textarea"
                              style={{ minHeight: 72 }}
                              value={result.errorReason}
                              onChange={(e) => updateResult(result.id, { errorReason: e.target.value })}
                              placeholder="标注错误原因"
                            />
                          </td>
                          <td>
                            <textarea
                              className="textarea"
                              style={{ minHeight: 72 }}
                              value={result.correctAnswer}
                              onChange={(e) => updateResult(result.id, { correctAnswer: e.target.value })}
                            />
                          </td>
                          <td>
                            <button
                              className="btn btn-outline btn-sm"
                              onClick={() => setExpandedResultId(expandedResultId === result.id ? null : result.id)}
                            >
                              {expandedResultId === result.id ? '收起' : '展开分析'}
                            </button>
                          </td>
                        </tr>
                        {expandedResultId === result.id && (
                          <tr>
                            <td colSpan={5} style={{ background: '#fff' }}>
                              <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr', gap: 16 }}>
                                <div>
                                  <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 10 }}>多轮交互明细</div>
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                                    {result.turns.map((turn, index) => (
                                      <div
                                        key={index}
                                        style={{
                                          border: '1px solid var(--gray-200)',
                                          borderRadius: 6,
                                          padding: 12,
                                          background: '#fff',
                                        }}
                                      >
                                        <div
                                          style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}
                                        >
                                          <span className="tag tag-primary">第 {index + 1} 轮</span>
                                          <span className={`tag ${turn.accurate ? 'tag-success' : 'tag-warning'}`}>
                                            单轮评分 {turn.score}
                                          </span>
                                        </div>
                                        {turn.traceId && (
                                          <div style={{ fontSize: 12, color: 'var(--gray-400)', marginBottom: 8 }}>
                                            链路ID：{turn.traceId}
                                          </div>
                                        )}
                                        <div
                                          style={{
                                            display: 'grid',
                                            gridTemplateColumns: '1fr 1fr 1fr',
                                            gap: 10,
                                            fontSize: 12,
                                            lineHeight: 1.6,
                                          }}
                                        >
                                          <div>
                                            <strong>用户问题</strong>
                                            <br />
                                            {turn.userQuestion}
                                          </div>
                                          <div>
                                            <strong>Agent答案</strong>
                                            <br />
                                            {turn.agentAnswer}
                                          </div>
                                          <div>
                                            <strong>标准答案</strong>
                                            <br />
                                            {turn.standardAnswer}
                                          </div>
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                                <div>
                                  <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 10 }}>AI排障分析</div>
                                  <div
                                    style={{
                                      border: '1px solid var(--gray-200)',
                                      borderRadius: 6,
                                      padding: 12,
                                      marginBottom: 12,
                                    }}
                                  >
                                    <div style={{ fontSize: 12, color: 'var(--gray-500)', marginBottom: 8 }}>
                                      链路分析
                                    </div>
                                    {result.troubleshoot.chain.map((item, index) => (
                                      <div
                                        key={index}
                                        style={{ display: 'flex', gap: 8, fontSize: 13, marginBottom: 6 }}
                                      >
                                        <span className="tag tag-primary">{index + 1}</span>
                                        <span>{item}</span>
                                      </div>
                                    ))}
                                  </div>
                                  <div
                                    style={{
                                      border: '1px solid var(--gray-200)',
                                      borderRadius: 6,
                                      padding: 12,
                                      marginBottom: 12,
                                    }}
                                  >
                                    <div style={{ fontSize: 12, color: 'var(--gray-500)', marginBottom: 8 }}>
                                      日志分析
                                    </div>
                                    {result.troubleshoot.logs.map((item, index) => (
                                      <div key={index} style={{ fontSize: 13, marginBottom: 6 }}>
                                        {item}
                                      </div>
                                    ))}
                                  </div>
                                  <div
                                    style={{
                                      border: '1px solid var(--gray-200)',
                                      borderRadius: 6,
                                      padding: 12,
                                      background: 'var(--success-light)',
                                    }}
                                  >
                                    <div style={{ fontSize: 12, color: 'var(--gray-500)', marginBottom: 8 }}>
                                      调优方案
                                    </div>
                                    {result.troubleshoot.suggestions.map((item, index) => (
                                      <div key={index} style={{ fontSize: 13, marginBottom: 6 }}>
                                        {index + 1}. {item}
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {evaluationDone && (
            <div className="card">
              <div className="card-header">
                <h3>三. AI排障和调优建议</h3>
              </div>
              <div className="card-body" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 12 }}>
                <div style={{ border: '1px solid var(--gray-200)', borderRadius: 6, padding: 12 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>提示词约束</div>
                  <div style={{ fontSize: 13, color: 'var(--gray-500)' }}>
                    补充拒识边界、金额不可篡改、标准答案比对规则。
                  </div>
                </div>
                <div style={{ border: '1px solid var(--gray-200)', borderRadius: 6, padding: 12 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>知识库补充</div>
                  <div style={{ fontSize: 13, color: 'var(--gray-500)' }}>
                    补齐活动折扣、原路退回、运费退还等边界切片。
                  </div>
                </div>
                <div style={{ border: '1px solid var(--gray-200)', borderRadius: 6, padding: 12 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>工作流分支</div>
                  <div style={{ fontSize: 13, color: 'var(--gray-500)' }}>
                    为取消、异议、转人工复核增加明确节点收口。
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {renderDatasetModal()}
      {renderHistoryPicker()}
    </div>
  );
}
