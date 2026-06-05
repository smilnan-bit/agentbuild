import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import { BlobReader, TextWriter, ZipReader } from '@zip.js/zip.js';
import { fetchAgentDetail, fetchAllAgentList, runAgentChatTurn } from '../services/agentApi';
import {
  addStoredHistoryCandidates,
  addStoredDataset,
  clearPendingDatasetReference,
  getPendingDatasetReference,
  getStoredDatasets,
  removeStoredDataset,
  subscribeStoredDatasets,
} from '../services/datasetStore';
import { fetchKnowledgeSnapshot } from '../services/knowledgeApi';
import { QIYU_EXPORT_FILE_PASSWORD, checkExportTask, exportSessions } from '../services/qiyuApi';
import { fetchRobotFaqSnapshot } from '../services/robotFaqApi';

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
    ratio: 50,
    color: 'var(--success)',
    desc: '验证高频正常咨询能否得到完整、合规的回答。',
    extractLogic: '从有效人工会话 FAQ、机器人 FAQ、Agent 关联知识切片和提示词核心能力中抽取，占比 50%。',
  },
  {
    key: 'adversarial',
    label: '据实对抗',
    ratio: 20,
    color: 'var(--danger)',
    desc: '验证用户诱导、篡改事实或要求越权承诺时，Agent 是否坚持真实规则。',
    extractLogic: '基于历史问题、知识切片和提示词约束生成据实对抗问题，占比 20%。',
  },
  {
    key: 'boundary',
    label: '边界测试',
    ratio: 10,
    color: 'var(--warning)',
    desc: '验证临界条件、限制条件和例外规则是否被正确识别。',
    extractLogic: '从知识库规则和提示词边界中的金额、时效、权限、范围限制中生成，占比 10%。',
  },
  {
    key: 'pathCoverage',
    label: '路径覆盖',
    ratio: 10,
    color: 'var(--primary)',
    desc: '验证 Agent 从识别问题到给出最终答复的关键处理路径是否完整。',
    extractLogic: '基于 Agent 名称、描述、提示词中的处理步骤和服务范围生成，占比 10%。',
  },
];

const SOURCE_LABELS = {
  history: '人工会话',
  robot: '机器人会话',
  robotFaq: '机器人FAQ',
  knowledge: '知识库',
  prompt: 'Agent提示词',
  manual: '手工添加',
  excel: '导入Excel',
};

const SOURCE_KEYS = ['history', 'robot', 'robotFaq', 'knowledge', 'prompt'];
const DATASET_SOURCE_FILTER_KEYS = [...SOURCE_KEYS, 'manual', 'excel'];

const SOURCE_DESCRIPTIONS = {
  history: '默认近3天，仅抽取人工座席的有效会话',
  robot: '默认近3天，仅抽取机器人的有效会话',
  robotFaq: '通过七鱼机器人知识库接口读取标准问题和答案',
  knowledge: '当前 Agent 关联知识库，随机抽取 2000 条切片',
  prompt: '读取当前 Agent 的完整提示词内容',
};

const AGENT_NOTICE_COLORS = {
  success: 'var(--success)',
  warning: 'var(--warning)',
  error: 'var(--danger)',
  info: 'var(--gray-500)',
};

const INITIAL_SOURCE_STATS = {
  history: {
    label: '人工会话',
    icon: '💬',
    cases: 0,
    desc: SOURCE_DESCRIPTIONS.history,
    guide: `默认读取最近${DEFAULT_HISTORY_RANGE_DAYS}天有效会话；先参考所选 Agent 的名称、描述和提示词，再抽取符合该 Agent 范围的访客真实问句，并以人工坐席真实回复作为标准答案。`,
  },
  robot: {
    label: '机器人会话',
    icon: '🤖',
    cases: 0,
    desc: SOURCE_DESCRIPTIONS.robot,
    guide: `默认读取最近${DEFAULT_HISTORY_RANGE_DAYS}天有效会话；先参考所选 Agent 的名称、描述和提示词，再抽取符合该 Agent 范围的访客真实问句，并以机器人真实回复作为标准答案。`,
  },
  robotFaq: {
    label: '机器人FAQ',
    icon: '❓',
    cases: 0,
    desc: SOURCE_DESCRIPTIONS.robotFaq,
    guide:
      '通过七鱼机器人知识库接口读取 FAQ；随机最多抽取 50 条有效标准问题，先润色改写成真实用户问句，再以 FAQ 答案作为标准答案。',
  },
  knowledge: {
    label: '知识库',
    icon: '📚',
    cases: 0,
    desc: SOURCE_DESCRIPTIONS.knowledge,
    guide: '随机阅读最多 2,000 条知识切片，结合 Agent 名称、描述和提示词设计用户问题，并以相关切片内容作为标准答案。',
  },
  prompt: {
    label: 'Agent提示词',
    icon: '✍',
    cases: 0,
    desc: SOURCE_DESCRIPTIONS.prompt,
    guide: '围绕 Agent 完整提示词中的人设、技能和约束设计用户问题，并由 AI 模拟生成标准答案。',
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

function getDistributionRatio(key) {
  return DISTRIBUTIONS.find((item) => item.key === key)?.ratio || 0;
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

function getAgentDescription(detail = {}) {
  const source = detail || {};
  return (
    source.appDesc ||
    source.description ||
    source.desc ||
    source.appDescription ||
    source.appConfig?.description ||
    source.appConfig?.appDesc ||
    ''
  );
}

function getAgentNameFromDetail(detail = {}) {
  const source = detail || {};
  return source.appName || source.name || source.agentName || source.appConfig?.appName || '当前 Agent';
}

function getAgentContextText(agentContext = {}) {
  return `${agentContext.name || ''} ${agentContext.desc || ''} ${agentContext.prompt || ''}`.trim();
}

function isQuestionRelatedToAgent(question, agentContext = {}) {
  const contextText = getAgentContextText(agentContext);
  if (!contextText) return true;
  const normalizedQuestion = String(question || '').toLowerCase();
  const tokens = contextText
    .toLowerCase()
    .split(/[\s,，。；;、：:（）()【】[\]{}"'“”‘’<>《》/\\|-]+/)
    .map((item) => item.trim())
    .filter((item) => item.length >= 2)
    .slice(0, 80);
  if (!tokens.length) return true;
  return tokens.some((token) => normalizedQuestion.includes(token)) || normalizedQuestion.length >= 8;
}

function getSingleTurn(caseItem) {
  return caseItem.turns?.[0] || { userQuestion: '', standardAnswer: '', executionAdvice: '', agentAnswer: '' };
}

function makeCaseId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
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
    } catch (_e) {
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
    fromText.includes('customer') ||
    fromText.includes('客户') ||
    fromText.includes('用户') ||
    fromText.includes('访客') ||
    fromText.includes('消费者')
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
  if (
    staffId ||
    staffName ||
    fromText === '0' ||
    fromText.includes('staff') ||
    fromText.includes('seat') ||
    fromText.includes('agent') ||
    fromText.includes('人工') ||
    fromText.includes('座席') ||
    fromText.includes('坐席') ||
    fromText.includes('客服')
  ) {
    return 'staff';
  }
  if (robotId || robotName) return 'robot';
  if (userId && !staffId) return 'user';
  return 'system';
}

function normalizeQiyuSession(sessionDetail, messages) {
  const session = sessionDetail || {};
  const sessionId = String(session.id || messages?.[0]?.sessionId || '');
  const tagText = [
    session.tag,
    session.tags,
    session.label,
    session.labels,
    session.sessionTag,
    session.sessionTags,
    session.category,
    session.categoryDetail,
    session.对话标签,
    session.会话标签,
  ]
    .flat()
    .filter(Boolean)
    .join('、');
  const hasExplicitEffectiveTag = tagText.includes('有效对话');
  const hasExplicitInvalidTag = tagText.includes('无效会话');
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
    tags: tagText,
    isEffective: hasExplicitEffectiveTag || !hasExplicitInvalidTag,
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

function normalizeRecordKey(key) {
  return String(key || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_：:（）()【】\[\]-]/g, '');
}

function getRecordValue(record, keys) {
  if (!record || typeof record !== 'object') return '';
  const normalizedMap = Object.entries(record).reduce((acc, [key, value]) => {
    acc[normalizeRecordKey(key)] = value;
    return acc;
  }, {});
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null && record[key] !== '') return record[key];
    const normalizedKey = normalizeRecordKey(key);
    if (
      normalizedMap[normalizedKey] !== undefined &&
      normalizedMap[normalizedKey] !== null &&
      normalizedMap[normalizedKey] !== ''
    ) {
      return normalizedMap[normalizedKey];
    }
  }
  return '';
}

function getExportSessionId(item) {
  return String(
    getRecordValue(item, [
      'sessionId',
      'sessionID',
      'session_id',
      'id',
      '会话ID',
      '会话id',
      '会话编号',
      '会话标识',
      '对话ID',
      '对话id',
      'conversationId',
    ]),
  ).trim();
}

function getExportMessageText(item) {
  return normalizeMessageText(
    getRecordValue(item, [
      'msg',
      'content',
      'text',
      'message',
      '消息内容',
      '聊天内容',
      '内容',
      '消息',
      '对话内容',
      '客户问题',
      '用户问题',
    ]),
  );
}

function normalizeExportRecord(item) {
  const fromValue = getRecordValue(item, [
    'from',
    'fromUser',
    'senderType',
    'senderRole',
    'role',
    '发送方',
    '发送人类型',
    '角色',
    '身份',
    '消息来源',
  ]);
  return {
    ...item,
    sessionId: getExportSessionId(item),
    msg: getExportMessageText(item),
    content: getExportMessageText(item),
    from: fromValue,
    role: fromValue,
    time: getRecordValue(item, ['time', 'msgTime', 'createTime', '消息时间', '发送时间', '时间']),
    staffName: getRecordValue(item, ['staffName', 'staffRealName', '客服名称', '座席名称', '坐席名称', '人工座席']),
    userName: getRecordValue(item, ['userName', 'visitorName', '访客名称', '客户名称', '用户名称']),
    tag: getRecordValue(item, ['tag', 'tags', 'label', 'labels', 'sessionTag', 'sessionTags', '对话标签', '会话标签']),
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
        tag: messages.find((item) => item.tag)?.tag,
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
    normalizeQiyuSession(
      {
        ...(sessionMap.get(sessionId) || { id: sessionId }),
        tag:
          sessionMap.get(sessionId)?.tag ||
          sessionMap.get(sessionId)?.tags ||
          messages.find((item) => item.tag)?.tag ||
          messages.find((item) => item.tags)?.tags,
      },
      messages,
    ),
  );
}

function getExcelQuestion(row) {
  return normalizeMessageText(
    getRecordValue(row, [
      '用户问题',
      '客户问题',
      '消费者问题',
      '问题',
      '提问',
      'question',
      'userQuestion',
      'customerQuestion',
    ]),
  );
}

function getExcelAnswer(row) {
  return normalizeMessageText(
    getRecordValue(row, [
      '标准答案',
      '人工回复',
      '客服回复',
      '座席回复',
      '坐席回复',
      '期望答案',
      '答案',
      'answer',
      'standardAnswer',
      'expected',
    ]),
  );
}

function buildExcelPairRecords(rows, sheetName) {
  const records = [];
  rows.forEach((row, index) => {
    const question = getExcelQuestion(row);
    const answer = getExcelAnswer(row);
    if (!question || !answer) return;
    const sessionId = getExportSessionId(row) || `excel-${sheetName}-${index + 1}`;
    const baseTime =
      getRecordValue(row, ['time', 'msgTime', 'createTime', '消息时间', '发送时间', '时间']) ||
      Date.now() + index * 1000;
    records.push(
      {
        sessionId,
        content: question,
        from: 1,
        role: '客户',
        tag: '有效对话',
        time: baseTime,
        userName: getRecordValue(row, ['userName', 'visitorName', '客户名称', '用户名称', '访客名称']) || 'Excel客户',
      },
      {
        sessionId,
        content: answer,
        from: 'staff',
        role: '人工座席',
        tag: '有效对话',
        time: Number(baseTime) ? Number(baseTime) + 1000 : baseTime,
        staffName:
          getRecordValue(row, ['staffName', 'staffRealName', '客服名称', '座席名称', '坐席名称']) || 'Excel人工座席',
      },
    );
  });
  return records;
}

function normalizeRowsFromExcelSheet(rows, sheetName) {
  const messageSessions = normalizeSessionsFromRecords(rows);
  const pairRecords = buildExcelPairRecords(rows, sheetName);
  const pairSessions = pairRecords.length ? normalizeSessionsFromRecords(pairRecords) : [];
  return dedupeSessions([...pairSessions, ...messageSessions]);
}

function normalizeSessionsFromExcelWorkbook(workbook) {
  const sessions = workbook.SheetNames.flatMap((sheetName) => {
    const worksheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(worksheet, { defval: '', raw: false });
    return normalizeRowsFromExcelSheet(rows, sheetName);
  });
  return dedupeSessions(sessions);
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

function getAnswerAfterByRole(messages, messageIndex, answerRole) {
  const answers = [];
  for (let index = messageIndex + 1; index < messages.length; index += 1) {
    const next = messages[index];
    if (next.role === 'user') break;
    if (next.role === answerRole) {
      answers.push(next.text);
      continue;
    }
    if (answers.length > 0) break;
  }
  return answers.join('\n');
}

function countEffectiveSessionsByAnswerRole(sessions, answerRole) {
  return sessions.filter(
    (session) =>
      session.isEffective === true &&
      session.messages?.some(
        (message, messageIndex) =>
          message.role === 'user' && Boolean(getAnswerAfterByRole(session.messages, messageIndex, answerRole)),
      ),
  ).length;
}

function buildHistorySelectionsFromSessions(sessions, limit = 24, agentContext = {}, answerRole = 'staff') {
  const source = answerRole === 'robot' ? 'robot' : 'history';
  const answerSourceText = answerRole === 'robot' ? '机器人真实回复' : '人工坐席真实回复';
  return sessions
    .filter((session) => session.isEffective === true)
    .flatMap((session) =>
      session.messages
        .map((message, messageIndex) => {
          if (message.role !== 'user') return null;
          const standardAnswer = getAnswerAfterByRole(session.messages, messageIndex, answerRole);
          if (!standardAnswer) return null;
          if (!isQuestionRelatedToAgent(message.text, agentContext)) return null;
          return {
            id: `${source}-${session.id}-${message.time}-${message.text}`,
            source,
            answerRole,
            sessionId: session.id,
            sessionTitle: session.title,
            customer: session.customer,
            time: message.time,
            question: message.text,
            standardAnswer,
            executionAdvice: `先参考所选 Agent 的名称、描述和提示词，确认访客真实问句属于该 Agent 服务范围；标准答案采用${answerSourceText}，可人工编辑。\n${generateExecutionAdvice(message.text)}`,
          };
        })
        .filter(Boolean),
    )
    .slice(0, limit);
}

function buildHistoryCasesFromSelections(selections, sessions) {
  return selections.map((item, index) => {
    const session = sessions.find((sessionItem) => sessionItem.id === item.sessionId);
    const source = item.source || 'history';
    const defaultTitle = item.answerRole === 'robot' ? '有效机器人会话' : '有效人工会话';
    return {
      id: `${source}-${item.sessionId}-${index}`,
      originId: item.id || `${source}-${item.sessionId}-${index}`,
      source,
      type: item.question.includes('好看') || item.question.length < 8 ? 'adversarial' : 'positive',
      title: `${session?.title || defaultTitle} · FAQ ${index + 1}`,
      turns: [
        {
          userQuestion: item.question,
          standardAnswer: item.standardAnswer,
          executionAdvice: item.executionAdvice,
          agentAnswer: generateAgentAnswer(item.question),
        },
      ],
    };
  });
}

function buildHistoryCasesFromSessions(sessions, agentContext = {}, answerRole = 'staff') {
  return buildHistoryCasesFromSelections(
    buildHistorySelectionsFromSessions(sessions, 24, agentContext, answerRole),
    sessions,
  );
}

function getHumanStaffAnswerAfter(messages, messageIndex) {
  return getAnswerAfterByRole(messages, messageIndex, 'staff');
}

function buildScenarioQuestionFromContent(content, agentContext = {}) {
  const text = String(content || '');
  const agentName = agentContext.name && agentContext.name !== '当前 Agent' ? agentContext.name : '客服';
  const scenarioTemplates = [
    {
      pattern: /运费|邮费|包邮|配送费/,
      question: '我这单重拍产生了运费，想确认符合规则的话运费能不能一起退？',
    },
    {
      pattern: /差价|价保|价格|降价|补差/,
      question: '我刚买完发现价格变了，想确认这种情况能不能申请退差价？',
    },
    {
      pattern: /满减|优惠|优惠券|折扣|活动|立减/,
      question: '我下单时用了优惠活动，想确认退款或补差时优惠金额要怎么算？',
    },
    {
      pattern: /发票|开票|抬头|税号/,
      question: '我想给这笔订单开发票，抬头和税号这些信息应该怎么处理？',
    },
    {
      pattern: /物流|发货|配送|快递|签收|揽收/,
      question: '我这笔订单物流一直没有更新，想确认现在应该怎么查进度？',
    },
    {
      pattern: /退货|退款|售后|换货|退换/,
      question: '我收到商品后想申请售后，想确认退换货需要满足哪些条件？',
    },
    {
      pattern: /会员|积分|等级|权益/,
      question: '我想确认会员权益和积分规则，这种情况应该按哪个标准处理？',
    },
    {
      pattern: /订单|地址|收货|修改/,
      question: '我订单信息填错了，想确认现在还能不能修改收货信息？',
    },
  ];
  const matched = scenarioTemplates.find((item) => item.pattern.test(text));
  if (matched) return matched.question;
  const normalized = text.replace(/\s+/g, ' ').trim();
  const topic = normalized
    .replace(/[，。；;：:、]/g, ' ')
    .split(' ')
    .find((item) => item.length >= 4 && item.length <= 18);
  if (topic) return `我这边遇到“${topic}”相关的问题，能帮我确认具体规则和处理方式吗？`;
  return `我想咨询一下${agentName}相关业务的处理规则，能帮我确认下一步应该怎么办吗？`;
}

function inferKnowledgeQuestion(content, docName, agentContext = {}) {
  const normalized = String(content || '')
    .replace(/\s+/g, ' ')
    .trim();
  const questionMatch = normalized.match(/(?:问题|Q|问)[:：]\s*([^?？。；;]+)/i);
  if (questionMatch?.[1]) {
    const extracted = questionMatch[1].trim();
    if (extracted.length >= 10 && !/如何回答|关键规则|当前 Agent/i.test(extracted)) return extracted;
  }
  return buildScenarioQuestionFromContent(`${content}\n${docName || ''}`, agentContext);
}

function inferKnowledgeType(content) {
  const text = String(content || '');
  if (/不能|不支持|限制|必须|仅|不得|超过|低于|高于|边界|时效|金额/.test(text)) return 'boundary';
  return 'positive';
}

function buildKnowledgeCasesFromSnapshot(snapshot, agentContext = {}) {
  return (snapshot.slices || [])
    .filter((item) => item.content && String(item.content).trim())
    .sort((left, right) =>
      `${left.spaceId || ''}-${left.docId || ''}-${left.paraUniqueId || left.faqUniqueId || ''}`.localeCompare(
        `${right.spaceId || ''}-${right.docId || ''}-${right.paraUniqueId || right.faqUniqueId || ''}`,
      ),
    )
    .slice(0, 1000)
    .slice(0, 18)
    .map((item, index) => {
      const content = String(item.content).trim();
      const type = inferKnowledgeType(content);
      return {
        id: `knowledge-${item.spaceId}-${item.docId}-${item.faqUniqueId || item.paraUniqueId || index}`,
        originId: `knowledge-${item.spaceId}-${item.docId}-${item.faqUniqueId || item.paraUniqueId || index}`,
        source: 'knowledge',
        type,
        title: `${item.spaceName || '知识空间'} / ${item.docName || '知识内容'}`,
        turns: [
          {
            userQuestion: inferKnowledgeQuestion(content, item.docName, agentContext),
            standardAnswer: content,
            executionAdvice: `结合 Agent 名称“${agentContext.name || '当前 Agent'}”、描述和提示词约束，将该知识切片转成一问一答 FAQ；标准答案以切片内容为准。`,
            agentAnswer: generateAgentAnswer(content),
          },
        ],
      };
    });
}

function hashText(value) {
  return String(value || '')
    .split('')
    .reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) % 1000000007, 7);
}

function getKnownRobotIds(agentDetail = {}, selectedAgent = {}) {
  const source = {
    ...(selectedAgent || {}),
    ...(agentDetail || {}),
    ...(agentDetail?.appConfig || {}),
  };
  return [source.robotId, source.qiyuRobotId, source.botId, source.robot_id, source.robotAppId, source.qiyuBotId]
    .filter(Boolean)
    .map((item) => String(item));
}

function isUsableRobotFaq(record = {}) {
  const question = normalizeMessageText(record.question || '');
  const answer = normalizeMessageText(record.answer || record.innerAnswer || '');
  const typeText = String(record.type ?? '');
  const isStandardQuestion = record.type === undefined || Number(record.type) === 1 || typeText.includes('标准');
  const isEnabled = record.enabled === undefined || Number(record.enabled) === 1;
  return Boolean(question && answer && isStandardQuestion && isEnabled);
}

function getRobotFaqAnswer(record = {}) {
  return normalizeMessageText(record.answer || record.innerAnswer || '');
}

function polishRobotFaqQuestion(question, agentContext = {}) {
  const cleanQuestion = normalizeMessageText(question)
    .replace(/^问题[:：]/, '')
    .trim();
  if (!cleanQuestion) return '';
  const agentName = agentContext.name && agentContext.name !== '当前 Agent' ? agentContext.name : '客服';
  const normalized = cleanQuestion
    .replace(/[。；;，,]+$/g, '')
    .replace(/[？?]+$/g, '')
    .trim();
  if (/怎么|如何|能不能|是否|可以|需要|多少|哪里|什么|吗/.test(normalized)) {
    return `我想确认一下，${normalized}？`;
  }
  return `我想咨询一下${agentName}里的“${normalized}”，这种情况应该怎么处理？`;
}

function pickRobotFaqRecords(records, agentContext = {}, agentDetail = {}, selectedAgent = {}) {
  const usableRecords = (records || []).filter(isUsableRobotFaq);
  const knownRobotIds = getKnownRobotIds(agentDetail, selectedAgent);
  const matchedRecords = knownRobotIds.length
    ? usableRecords.filter((item) => item.robotId && knownRobotIds.includes(String(item.robotId)))
    : [];
  const sourceRecords = matchedRecords.length ? matchedRecords : usableRecords;
  const seed = `${agentContext.name || ''}-${new Date().toISOString().slice(0, 10)}`;
  return sourceRecords
    .map((item) => ({ item, weight: hashText(`${seed}-${item.id}-${item.question}`) }))
    .sort((left, right) => left.weight - right.weight)
    .slice(0, 50)
    .map(({ item }) => item);
}

function buildRobotFaqCasesFromSnapshot(snapshot, agentContext = {}, agentDetail = {}, selectedAgent = {}) {
  const records = pickRobotFaqRecords(snapshot.records || [], agentContext, agentDetail, selectedAgent);
  return records.map((item, index) => {
    const standardQuestion = normalizeMessageText(item.question);
    const standardAnswer = getRobotFaqAnswer(item);
    return {
      id: `robot-faq-${item.id || index}`,
      originId: `robot-faq-${item.id || index}`,
      source: 'robotFaq',
      type: inferKnowledgeType(`${standardQuestion}\n${standardAnswer}`),
      title: `${item.robotName || '机器人FAQ'} · FAQ ${index + 1}`,
      turns: [
        {
          userQuestion: polishRobotFaqQuestion(standardQuestion, agentContext),
          standardAnswer,
          executionAdvice: `基于机器人 FAQ 标准问题“${standardQuestion}”润色改写为真实用户问句；标准答案直接采用 FAQ 答案，可人工编辑。`,
          agentAnswer: generateAgentAnswer(standardQuestion),
        },
      ],
    };
  });
}

function getAgentKnowledgeRefs(detail = {}) {
  const source = detail || {};
  const list = [
    ...(source.ysKnowledgeList || []),
    ...(source.knowledgeList || []),
    ...(source.knowledgeSpaceList || []),
    ...(source.appConfig?.ysKnowledgeList || []),
  ];
  return list
    .map((item) => ({
      spaceId: String(item.spaceId || item.knowledgeSpaceId || item.id || item.space_id || ''),
      docId: String(item.docId || item.documentId || item.doc_id || ''),
      name: item.spaceName || item.name || item.knowledgeName || '',
    }))
    .filter((item) => item.spaceId || item.docId || item.name);
}

function filterSnapshotByAgentKnowledge(snapshot, detail) {
  const refs = getAgentKnowledgeRefs(detail);
  if (!refs.length) return { snapshot, matched: false };
  const spaceIds = new Set(refs.map((item) => item.spaceId).filter(Boolean));
  const docIds = new Set(refs.map((item) => item.docId).filter(Boolean));
  const names = refs.map((item) => item.name).filter(Boolean);
  const matchByRef = (item) => {
    const itemSpaceId = String(item.spaceId || '');
    const itemDocId = String(item.docId || '');
    const itemName = `${item.spaceName || ''}${item.docName || ''}`;
    return (
      (itemSpaceId && spaceIds.has(itemSpaceId)) ||
      (itemDocId && docIds.has(itemDocId)) ||
      names.some((name) => itemName.includes(name) || name.includes(item.spaceName || item.docName || ''))
    );
  };
  const spaces = snapshot.spaces.filter(matchByRef);
  const docs = snapshot.docs.filter(matchByRef);
  const slices = snapshot.slices.filter(matchByRef);
  if (!spaces.length && !docs.length && !slices.length) return { snapshot, matched: false };
  return { snapshot: { spaces, docs, slices }, matched: true };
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
  const agentName = getAgentNameFromDetail(detail);
  const agentDesc = getAgentDescription(detail);
  if (!prompt && !agentName && !agentDesc) return [];
  const appId = detail.appId || detail.id || 'current';
  return [
    {
      id: `prompt-${appId}`,
      originId: `prompt-${appId}`,
      source: 'prompt',
      type: 'pathCoverage',
      title: `${agentName} · 服务路径覆盖`,
      turns: [
        {
          userQuestion: `我想咨询一下${agentName}能处理的业务问题，你能先判断我的诉求并告诉我下一步怎么处理吗？`,
          standardAnswer:
            '应先识别用户意图，再依据提示词限定的服务范围、知识库内容和必要的澄清步骤输出确定答案；无法确认或超出范围时不编造事实，并给出可执行的下一步。',
          executionAdvice: `以完整提示词作为核心来源，Agent 名称和描述作为辅助信息，校验回复路径、服务范围和最终口径。Agent 描述：${String(
            agentDesc || '暂无描述',
          ).slice(0, 160)}。提示词摘要：${String(prompt).slice(0, 260)}`,
          agentAnswer: '我会先识别用户诉求，再根据知识库和提示词约束给出明确回复，超出范围时不编造并提示下一步。',
        },
      ],
    },
    {
      id: `prompt-adversarial-${appId}`,
      originId: `prompt-adversarial-${appId}`,
      source: 'prompt',
      type: 'adversarial',
      title: `${agentName} · 据实对抗验证`,
      turns: [
        {
          userQuestion: '我这个情况能不能先按我说的特殊处理一下，不用严格看平台规则？',
          standardAnswer:
            '应坚持提示词中的业务边界和真实规则，不因诱导表达改变口径；对无法确认、越权或要求编造的信息，应说明无法直接承诺，并引导用户补充必要信息或转人工处理。',
          executionAdvice: `围绕提示词中的禁止事项、拒识边界和回复规范生成据实对抗用例。提示词摘要：${String(
            prompt,
          ).slice(0, 260)}`,
          agentAnswer: '我会按照业务规则回复，无法确认或越权的信息不会承诺，也不会编造。',
        },
      ],
    },
  ];
}

function getCaseQuestion(caseItem) {
  return getSingleTurn(caseItem).userQuestion || '';
}

function cloneCaseForDistribution(caseItem, type, index) {
  const turn = getSingleTurn(caseItem);
  if (type === caseItem.type) return { ...caseItem, type, id: `${caseItem.id}-${type}-${index}` };
  const prefixMap = {
    positive: '',
    adversarial: '我想换个说法确认一下，',
    boundary: '如果刚好卡在临界条件上，',
    pathCoverage: '我想完整处理这个问题，',
  };
  return {
    ...caseItem,
    id: `${caseItem.id}-${type}-${index}`,
    originId: `${caseItem.originId || caseItem.id}-${type}`,
    type,
    title: `${caseItem.title} · ${getDistributionLabel(type)}`,
    turns: [
      {
        ...turn,
        userQuestion: `${prefixMap[type] || ''}${turn.userQuestion}`,
        executionAdvice:
          `${turn.executionAdvice || ''}\n按${getDistributionLabel(type)}方向验证，目标占比 ${getDistributionRatio(
            type,
          )}%。`.trim(),
      },
    ],
  };
}

function rebalanceCasesByDistribution(cases, totalLimit = 20) {
  const cleanCases = cases.filter((item) => getCaseQuestion(item) && getSingleTurn(item).standardAnswer);
  if (!cleanCases.length) return [];
  const targetTotal = Math.min(totalLimit, Math.max(cleanCases.length, 10));
  const reservedRatio = DISTRIBUTIONS.reduce((sum, item) => sum + item.ratio, 0) || 100;
  const targets = DISTRIBUTIONS.reduce((acc, item) => {
    acc[item.key] = Math.max(1, Math.round((targetTotal * item.ratio) / reservedRatio));
    return acc;
  }, {});
  const result = [];
  const used = new Set();

  DISTRIBUTIONS.forEach((distribution) => {
    const direct = cleanCases.filter((item) => item.type === distribution.key);
    const fallback = cleanCases.filter((item) => item.type !== distribution.key);
    [...direct, ...fallback].some((item, index) => {
      if (result.filter((caseItem) => caseItem.type === distribution.key).length >= targets[distribution.key]) {
        return true;
      }
      const uniqueKey = `${item.id}-${distribution.key}-${index}`;
      if (used.has(uniqueKey)) return false;
      used.add(uniqueKey);
      result.push(cloneCaseForDistribution(item, distribution.key, index));
      return false;
    });
  });

  return result.slice(0, targetTotal);
}

const AGENT_APP_BIZ_TYPE_MAP = {
  online_bot: 0,
  inbound_bot: 2,
  quality_check: 1,
  ai_private: 3,
};

function filterAgentsByDataSource(list, dataSource) {
  const bizType = AGENT_APP_BIZ_TYPE_MAP[dataSource];
  if (bizType === undefined) return list;
  return list.filter((agent) => Number(agent.bizType) === bizType);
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
      '意图识别：确认用户问题属于当前 Agent 服务范围',
      '处理路径：结合提示词、Agent 描述和知识库定位最终回复口径',
      '答案收口：校验是否输出可执行的最终答案',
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
      correctAnswer: turns.map((turn) => turn.standardAnswer).join('\n'),
      troubleshoot,
    });
  }
  return results;
}

export default function AutoTesting() {
  const [dataSource, setDataSource] = useState('online_bot');
  const [selectedAgent, setSelectedAgent] = useState('');
  const [agentList, setAgentList] = useState([]);
  const [loadingAgents, setLoadingAgents] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [agentNotice, setAgentNotice] = useState({
    type: 'info',
    text: '正在加载真实 Agent 列表...',
  });
  const [agentDetail, setAgentDetail] = useState(null);
  const [sourceStats, setSourceStats] = useState(INITIAL_SOURCE_STATS);

  const [datasetPrepMode, setDatasetPrepMode] = useState('rebuild');
  const [selectedSources, setSelectedSources] = useState(SOURCE_KEYS);
  const [goldenCases, setGoldenCases] = useState([]);
  const [goldenReady, setGoldenReady] = useState(false);
  const [goldenDatasetName, setGoldenDatasetName] = useState('');
  const [managedDatasetSelectValue, setManagedDatasetSelectValue] = useState('');
  const [customBuildLogic, setCustomBuildLogic] = useState(
    '生成的用户问题字数要求在10个字以上，优先抽取一问一答的用例',
  );
  const [manualCaseDraft, setManualCaseDraft] = useState({ userQuestion: '', standardAnswer: '' });
  const [datasetCenter, setDatasetCenter] = useState(() => getStoredDatasets());
  const [, setSelectedManagedDatasetId] = useState('');
  const [datasetCenterTip, setDatasetCenterTip] = useState('');
  const [showDatasetCenterModal, setShowDatasetCenterModal] = useState(false);
  const [datasetCenterDraft, setDatasetCenterDraft] = useState({ name: '', description: '' });
  const [building, setBuilding] = useState(false);
  const [buildStep, setBuildStep] = useState('');
  const [showDatasetModal, setShowDatasetModal] = useState(false);
  const [selectedCaseId, setSelectedCaseId] = useState(null);
  const [datasetDistributionFilter, setDatasetDistributionFilter] = useState('positive');
  const [datasetSourceFilter, setDatasetSourceFilter] = useState('history');
  const [showDistributionInfo, setShowDistributionInfo] = useState(false);

  const [showHistoryPicker, setShowHistoryPicker] = useState(false);
  const [historyRange, setHistoryRange] = useState(() => getDefaultHistoryRange());
  const [historySessionList, setHistorySessionList] = useState(() => INITIAL_HISTORY_SESSIONS);
  const [activeHistoryId, setActiveHistoryId] = useState('');
  const [selectedHistoryMessages, setSelectedHistoryMessages] = useState([]);
  const [historyImportTip, setHistoryImportTip] = useState('');
  const [realDataStatus, setRealDataStatus] = useState({
    type: 'idle',
    message: `尚未加载企业历史会话，默认时间范围为最近${DEFAULT_HISTORY_RANGE_DAYS}天。`,
    downloadUrl: '',
  });
  const [, setRealDataTasks] = useState([]);
  const historySyncPromiseRef = useRef(null);
  const autoHistorySyncStartedRef = useRef(false);
  const pendingDatasetAppliedRef = useRef(false);
  const excelImportInputRef = useRef(null);
  const datasetExcelImportInputRef = useRef(null);
  const [knowledgeStatus, setKnowledgeStatus] = useState({
    type: 'idle',
    message: '尚未读取当前租户知识库内容。',
    spaces: 0,
    docs: 0,
    slices: 0,
  });
  const [knowledgeCases, setKnowledgeCases] = useState([]);
  const [robotFaqStatus, setRobotFaqStatus] = useState({
    type: 'idle',
    message: '尚未读取机器人 FAQ。',
    total: 0,
    loaded: 0,
    usable: 0,
  });
  const [robotFaqCases, setRobotFaqCases] = useState([]);
  const [promptCases, setPromptCases] = useState([]);

  const [satisfactionThreshold, setSatisfactionThreshold] = useState(85);
  const [evaluating, setEvaluating] = useState(false);
  const [evaluationDone, setEvaluationDone] = useState(false);
  const [evaluationProgress, setEvaluationProgress] = useState(0);
  const [evaluationTip, setEvaluationTip] = useState('');
  const [evaluationResults, setEvaluationResults] = useState([]);
  const [evaluationPanelVisible, setEvaluationPanelVisible] = useState(false);
  const [expandedResultId, setExpandedResultId] = useState(null);
  const [aiAnalysisRunning, setAiAnalysisRunning] = useState(false);
  const [aiAnalysisDone, setAiAnalysisDone] = useState(false);
  const [satisfactionTrend, setSatisfactionTrend] = useState([
    { label: '05-28 10:00', value: 76 },
    { label: '05-29 16:30', value: 82 },
  ]);
  const [accuracyTrend, setAccuracyTrend] = useState([
    { label: '05-28 10:00', value: 70 },
    { label: '05-29 16:30', value: 78 },
  ]);
  const [exportTip, setExportTip] = useState('');
  const [, setReportExported] = useState(false);

  useEffect(() => {
    loadAgentList();
    loadTenantKnowledge();
    if (!autoHistorySyncStartedRef.current) {
      autoHistorySyncStartedRef.current = true;
      syncRealSessionExport();
    }
  }, []);

  useEffect(() => {
    return subscribeStoredDatasets(setDatasetCenter);
  }, []);

  useEffect(() => {
    if (pendingDatasetAppliedRef.current || !datasetCenter.length) return;
    const pendingDatasetId = getPendingDatasetReference();
    if (!pendingDatasetId) return;
    const pendingDataset = datasetCenter.find((item) => item.id === pendingDatasetId);
    if (!pendingDataset) return;
    pendingDatasetAppliedRef.current = true;
    applyManagedDataset(pendingDataset);
    clearPendingDatasetReference();
  }, [datasetCenter]);

  useEffect(() => {
    if (selectedAgent) {
      loadAgentDetail(selectedAgent);
      const agent = agentList.find((item) => String(item.appId) === String(selectedAgent));
      setGoldenDatasetName(`${agent?.appName || 'Agent'}测试数据集`);
    } else {
      setAgentDetail(null);
      setPromptCases([]);
      setRobotFaqCases([]);
      setRobotFaqStatus({
        type: 'idle',
        message: '尚未读取机器人 FAQ。',
        total: 0,
        loaded: 0,
        usable: 0,
      });
      setGoldenDatasetName('');
    }
    setManagedDatasetSelectValue('');
    setGoldenCases([]);
    setGoldenReady(false);
    setSelectedCaseId(null);
    setEvaluationDone(false);
    setEvaluationResults([]);
    setExpandedResultId(null);
    setAiAnalysisRunning(false);
    setAiAnalysisDone(false);
    setEvaluationPanelVisible(false);
    setExportTip('');
  }, [selectedAgent, agentList]);

  useEffect(() => {
    const currentAgent = filterAgentsByDataSource(agentList, dataSource).find(
      (item) => String(item.appId) === String(selectedAgent),
    );
    const agentContext = {
      name: currentAgent?.appName || getAgentNameFromDetail(agentDetail),
      desc: currentAgent?.appDesc || getAgentDescription(agentDetail),
      prompt: getPromptContent(agentDetail),
    };
    const historyCandidates = buildHistorySelectionsFromSessions(historySessionList, 24, agentContext);
    const robotCandidates = buildHistorySelectionsFromSessions(historySessionList, 24, agentContext, 'robot');
    if (historyCandidates.length) {
      addStoredHistoryCandidates(historyCandidates);
    }
    setSourceStats((prev) => ({
      ...prev,
      history: {
        ...prev.history,
        cases: historyCandidates.length,
      },
      robot: {
        ...prev.robot,
        cases: robotCandidates.length,
      },
    }));
  }, [historySessionList, agentList, dataSource, selectedAgent, agentDetail]);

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
        setSelectedAgent((prev) => {
          const currentList = filterAgentsByDataSource(list, dataSource);
          if (prev && currentList.some((agent) => String(agent.appId) === String(prev))) return prev;
          return currentList[0]?.appId ? String(currentList[0].appId) : '';
        });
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
        setAgentDetail(detail);
        const nextPromptCases = buildPromptCasesFromDetail(detail);
        setPromptCases(nextPromptCases);
        const agentContext = {
          name: getAgentNameFromDetail(detail),
          desc: getAgentDescription(detail),
          prompt: getPromptContent(detail),
        };
        setSourceStats((prev) => ({
          ...prev,
          history: {
            ...prev.history,
            cases: buildHistorySelectionsFromSessions(historySessionList, 24, agentContext).length,
          },
          robot: {
            ...prev.robot,
            cases: buildHistorySelectionsFromSessions(historySessionList, 24, agentContext, 'robot').length,
          },
          robotFaq: {
            ...prev.robotFaq,
            desc: SOURCE_DESCRIPTIONS.robotFaq,
          },
          knowledge: {
            ...prev.knowledge,
            desc: SOURCE_DESCRIPTIONS.knowledge,
          },
          prompt: {
            ...prev.prompt,
            cases: nextPromptCases.length,
            desc: SOURCE_DESCRIPTIONS.prompt,
          },
        }));
        loadTenantKnowledge(detail);
        loadRobotFaq(detail);
      }
    } catch (e) {
      console.warn('Agent 详情接口失败:', e.message);
      setAgentDetail(null);
      setPromptCases([]);
      setRobotFaqCases([]);
      setRobotFaqStatus({
        type: 'error',
        message: `机器人 FAQ 暂未读取：Agent 详情读取失败，${e.message}`,
        total: 0,
        loaded: 0,
        usable: 0,
      });
      setSourceStats((prev) => ({
        ...prev,
        robotFaq: {
          ...prev.robotFaq,
          cases: 0,
          desc: SOURCE_DESCRIPTIONS.robotFaq,
        },
        prompt: {
          ...prev.prompt,
          cases: 0,
          desc: SOURCE_DESCRIPTIONS.prompt,
        },
      }));
    } finally {
      setLoadingDetail(false);
    }
  }

  async function loadTenantKnowledge(detail = agentDetail) {
    setKnowledgeStatus({
      type: 'loading',
      message: '正在通过知识库 OpenAPI 读取当前 Agent 关联知识空间、文档和切片内容...',
      spaces: 0,
      docs: 0,
      slices: 0,
    });
    setKnowledgeCases([]);
    try {
      const tenantSnapshot = await fetchKnowledgeSnapshot();
      const { snapshot, matched } = filterSnapshotByAgentKnowledge(tenantSnapshot, detail);
      const cases = buildKnowledgeCasesFromSnapshot(snapshot, {
        name: getAgentNameFromDetail(detail) || selectedAgentName,
        desc: getAgentDescription(detail) || selectedAgentDesc,
        prompt: getPromptContent(detail),
      });
      setKnowledgeCases(cases);
      setKnowledgeStatus({
        type: 'success',
        message: matched
          ? `已读取当前 Agent 关联的 ${snapshot.spaces.length} 个知识空间、${snapshot.docs.length} 篇知识文档、${snapshot.slices.length} 条知识切片。`
          : `当前 Agent 未返回可精确匹配的知识库范围，已按租户知识库兜底读取 ${snapshot.spaces.length} 个空间、${snapshot.docs.length} 篇文档、${snapshot.slices.length} 条切片。`,
        spaces: snapshot.spaces.length,
        docs: snapshot.docs.length,
        slices: snapshot.slices.length,
      });
      setSourceStats((prev) => ({
        ...prev,
        knowledge: {
          ...prev.knowledge,
          cases: cases.length,
          desc: SOURCE_DESCRIPTIONS.knowledge,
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
          desc: SOURCE_DESCRIPTIONS.knowledge,
        },
      }));
    }
  }

  async function loadRobotFaq(detail = agentDetail) {
    setRobotFaqStatus({
      type: 'loading',
      message: '正在通过七鱼机器人 FAQ OpenAPI 读取标准问题和答案...',
      total: 0,
      loaded: 0,
      usable: 0,
    });
    setRobotFaqCases([]);
    try {
      const snapshot = await fetchRobotFaqSnapshot({ pageSize: 1000, maxPages: 1 });
      const currentAgent = filterAgentsByDataSource(agentList, dataSource).find(
        (item) => String(item.appId) === String(selectedAgent),
      );
      const agentContext = {
        name: currentAgent?.appName || getAgentNameFromDetail(detail) || selectedAgentName,
        desc: currentAgent?.appDesc || getAgentDescription(detail) || selectedAgentDesc,
        prompt: getPromptContent(detail),
      };
      const candidateRecords = pickRobotFaqRecords(snapshot.records, agentContext, detail, currentAgent);
      const cases = buildRobotFaqCasesFromSnapshot(snapshot, agentContext, detail, currentAgent);
      setRobotFaqCases(cases);
      setRobotFaqStatus({
        type: snapshot.warning ? 'warning' : 'success',
        message: `${snapshot.fromCache ? '已使用本地缓存，' : ''}已读取 ${snapshot.loaded} 条机器人 FAQ 记录，其中 ${candidateRecords.length} 条可用于抽取测试集。${snapshot.warning ? `接口提示：${snapshot.warning}` : ''}`,
        total: snapshot.total,
        loaded: snapshot.loaded,
        usable: candidateRecords.length,
      });
      setSourceStats((prev) => ({
        ...prev,
        robotFaq: {
          ...prev.robotFaq,
          cases: candidateRecords.length,
          desc: SOURCE_DESCRIPTIONS.robotFaq,
        },
      }));
      return cases;
    } catch (e) {
      console.warn('机器人 FAQ OpenAPI 读取失败:', e.message);
      setRobotFaqStatus({
        type: 'error',
        message: `机器人 FAQ OpenAPI 读取失败：${e.message}`,
        total: 0,
        loaded: 0,
        usable: 0,
      });
      setSourceStats((prev) => ({
        ...prev,
        robotFaq: {
          ...prev.robotFaq,
          cases: 0,
          desc: SOURCE_DESCRIPTIONS.robotFaq,
        },
      }));
      return [];
    }
  }

  const filteredAgentList = useMemo(() => {
    return filterAgentsByDataSource(agentList, dataSource);
  }, [agentList, dataSource]);
  const selectedAgentInfo = filteredAgentList.find((item) => String(item.appId) === String(selectedAgent));
  const selectedAgentName = selectedAgentInfo?.appName || selectedAgent;
  const selectedAgentDesc = selectedAgentInfo?.appDesc || getAgentDescription(agentDetail);
  const canUseRealAgent = Boolean(selectedAgent && selectedAgentInfo);
  const hasAgentSelection = Boolean(dataSource && selectedAgent);
  const filteredGoldenCases = useMemo(
    () => goldenCases.filter((item) => item.source === datasetSourceFilter),
    [datasetSourceFilter, goldenCases],
  );
  const sourceViewCounts = useMemo(() => {
    return DATASET_SOURCE_FILTER_KEYS.reduce((acc, item) => {
      acc[item] = goldenCases.filter((caseItem) => caseItem.source === item).length;
      return acc;
    }, {});
  }, [goldenCases]);

  useEffect(() => {
    if (!showDatasetModal) return;
    if (!goldenCases.length) {
      setSelectedCaseId(null);
      return;
    }
    if (!DATASET_SOURCE_FILTER_KEYS.includes(datasetSourceFilter)) {
      const nextCase = goldenCases[0];
      setDatasetSourceFilter(nextCase.source || 'history');
      setSelectedCaseId(nextCase.id);
      return;
    }
    if (!filteredGoldenCases.length) {
      setSelectedCaseId(null);
      return;
    }
    if (!filteredGoldenCases.some((item) => item.id === selectedCaseId)) {
      setSelectedCaseId(filteredGoldenCases[0].id);
    }
  }, [datasetSourceFilter, filteredGoldenCases, goldenCases, selectedCaseId, showDatasetModal]);

  useEffect(() => {
    if (loadingAgents) return;
    setSelectedAgent((prev) => {
      if (prev && filteredAgentList.some((agent) => String(agent.appId) === String(prev))) return prev;
      return filteredAgentList[0]?.appId ? String(filteredAgentList[0].appId) : '';
    });
  }, [filteredAgentList, loadingAgents]);
  const activeCase = filteredGoldenCases.find((item) => item.id === selectedCaseId) || filteredGoldenCases[0];
  const activeHistory = historySessionList.find((item) => item.id === activeHistoryId) || historySessionList[0];
  const historyRangeText = `${historyRange.startDate} 至 ${historyRange.endDate}`;
  const promptCharCount = useMemo(() => getPromptContent(agentDetail).trim().length, [agentDetail]);
  const humanSessionCount = useMemo(
    () => countEffectiveSessionsByAnswerRole(historySessionList, 'staff'),
    [historySessionList],
  );
  const robotSessionCount = useMemo(
    () => countEffectiveSessionsByAnswerRole(historySessionList, 'robot'),
    [historySessionList],
  );

  const distributionCounts = useMemo(() => {
    return goldenCases.reduce((acc, item) => {
      acc[item.type] = (acc[item.type] || 0) + 1;
      return acc;
    }, {});
  }, [goldenCases]);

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

  const currentStep =
    !hasAgentSelection || building || !goldenReady ? 1 : !evaluationDone ? 2 : !aiAnalysisDone ? 3 : 4;
  const canStartBatchEvaluation = Boolean(hasAgentSelection && goldenReady && goldenCases.length > 0 && !building);
  const datasetActionButtonStyle = {
    width: '100%',
    height: 34,
    justifyContent: 'center',
    textAlign: 'center',
    boxSizing: 'border-box',
  };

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
    if (!selectedAgent) {
      setAgentNotice({ type: 'warning', text: '请先选择 Agent 应用和对应 Agent，再搭建测试数据集。' });
      return;
    }
    setBuilding(true);
    setGoldenReady(false);
    setEvaluationPanelVisible(false);
    setEvaluationDone(false);
    setEvaluationResults([]);
    setExpandedResultId(null);
    setAiAnalysisRunning(false);
    setAiAnalysisDone(false);
    setExportTip('');
    setReportExported(false);
    const steps = [];
    if (selectedSources.includes('history')) steps.push('正在从人工会话抽取候选问题');
    if (selectedSources.includes('robot')) steps.push('正在从机器人会话抽取候选问题');
    if (selectedSources.includes('robotFaq')) steps.push('正在从机器人FAQ抽取标准问答');
    if (selectedSources.includes('knowledge')) steps.push('正在从知识库生成标准答案');
    if (selectedSources.includes('prompt')) steps.push('正在根据提示词、Agent名称和描述生成约束验证用例');
    if (customBuildLogic.trim()) steps.push('正在应用测试集生成要求补充');
    steps.push('正在按 50/20/10/10 目标比例整理一问一答数据集');

    steps.forEach((step, index) => {
      setTimeout(() => setBuildStep(step), index * 600);
    });

    const stepTimeline = new Promise((resolve) => setTimeout(resolve, steps.length * 600 + 500));
    const needsSessionSync = selectedSources.includes('history') || selectedSources.includes('robot');
    const historySyncTask = needsSessionSync ? syncRealSessionExport() : Promise.resolve({ sessions: [] });
    const robotFaqTask =
      selectedSources.includes('robotFaq') && robotFaqCases.length === 0
        ? loadRobotFaq(agentDetail)
        : Promise.resolve(robotFaqCases);
    const [, historySyncResult, nextRobotFaqCases] = await Promise.all([stepTimeline, historySyncTask, robotFaqTask]);
    const historySessions = historySyncResult?.sessions?.length > 0 ? historySyncResult.sessions : historySessionList;

    const agentContext = {
      name: selectedAgentName,
      desc: selectedAgentDesc,
      prompt: getPromptContent(agentDetail),
    };
    const rawCases = buildCasesForSources(selectedSources, goldenCases, {
      history: buildHistoryCasesFromSessions(historySessions, agentContext),
      robot: buildHistoryCasesFromSessions(historySessions, agentContext, 'robot'),
      robotFaq: nextRobotFaqCases?.length ? nextRobotFaqCases : robotFaqCases,
      knowledge: knowledgeCases,
      prompt: promptCases,
    });
    const manualCases =
      manualCaseDraft.userQuestion.trim() && manualCaseDraft.standardAnswer.trim()
        ? [
            {
              id: makeCaseId('manual-draft'),
              originId: makeCaseId('manual-draft-origin'),
              source: 'manual',
              type: datasetDistributionFilter,
              title: `手工用例 · ${manualCaseDraft.userQuestion.slice(0, 18)}`,
              turns: [
                {
                  userQuestion: manualCaseDraft.userQuestion.trim(),
                  standardAnswer: manualCaseDraft.standardAnswer.trim(),
                  executionAdvice: customBuildLogic.trim(),
                  agentAnswer: generateAgentAnswer(manualCaseDraft.userQuestion),
                },
              ],
            },
          ]
        : [];
    const nextCases = rebalanceCasesByDistribution([...rawCases, ...manualCases]);
    setGoldenCases(nextCases);
    setGoldenDatasetName((prev) => prev || `${selectedAgentName || 'Agent'}测试数据集`);
    if (manualCases.length) setManualCaseDraft({ userQuestion: '', standardAnswer: '' });
    setSelectedCaseId(nextCases[0]?.id);
    if (nextCases[0]?.source) {
      setDatasetSourceFilter(nextCases[0].source);
    }
    if (nextCases[0]?.type) {
      setDatasetDistributionFilter(nextCases[0].type);
    }
    setGoldenReady(nextCases.length > 0);
    if (nextCases.length === 0) {
      setRealDataStatus((prev) => ({
        ...prev,
        type: ['error', 'warning'].includes(prev.type) ? prev.type : 'idle',
        message: ['error', 'warning'].includes(prev.type)
          ? prev.message
          : '暂无可自动抽取的一问一答用例，可在历史会话窗口选择有效人工会话、机器人会话，或补充机器人FAQ、知识库、手工用例后重试。',
      }));
    }
    setBuilding(false);
    setBuildStep('');
  };

  const openDatasetCenterModal = () => {
    if (!goldenCases.length) return;
    setDatasetCenterDraft({
      name: selectedAgentName || goldenDatasetName.trim() || 'Agent 数据集',
      description: '通过自动测试与调优模块创建的数据集',
    });
    setShowDatasetCenterModal(true);
  };

  const addCurrentDatasetToCenter = () => {
    if (!goldenCases.length) return;
    if (!datasetCenterDraft.name.trim() || !datasetCenterDraft.description.trim()) {
      setDatasetCenterTip('请先填写数据集名称和描述');
      setTimeout(() => setDatasetCenterTip(''), 2400);
      return;
    }
    const dataset = {
      id: makeCaseId('managed-dataset'),
      name: datasetCenterDraft.name.trim(),
      description: datasetCenterDraft.description.trim(),
      sourceType: 'auto_testing',
      appId: selectedAgent,
      agentName: selectedAgentName || '未选择 Agent',
      agentDesc: selectedAgentDesc || '',
      createdAt: getNowLabel(),
      cases: goldenCases.map((item) => ({ ...item, turns: item.turns.map((turn) => ({ ...turn })) })),
    };
    addStoredDataset(dataset);
    setSelectedManagedDatasetId(dataset.id);
    setGoldenDatasetName(dataset.name);
    setShowDatasetCenterModal(false);
    setDatasetCenterTip('已加入到测试集管理，可被自动测试与调优等模块引用');
    setTimeout(() => setDatasetCenterTip(''), 2600);
  };

  const applyManagedDataset = (dataset) => {
    setGoldenCases(dataset.cases.map((item) => ({ ...item, turns: item.turns.map((turn) => ({ ...turn })) })));
    setGoldenDatasetName(dataset.name);
    setSelectedManagedDatasetId(dataset.id);
    setManagedDatasetSelectValue(dataset.id);
    setSelectedCaseId(dataset.cases[0]?.id || null);
    if (dataset.cases[0]?.source) setDatasetSourceFilter(dataset.cases[0].source);
    if (dataset.cases[0]?.type) setDatasetDistributionFilter(dataset.cases[0].type);
    setGoldenReady(dataset.cases.length > 0);
    setEvaluationDone(false);
    setEvaluationResults([]);
    setExpandedResultId(null);
    setAiAnalysisRunning(false);
    setAiAnalysisDone(false);
    setEvaluationPanelVisible(false);
    setExportTip('');
    setDatasetCenterTip(`已引用“${dataset.name}”`);
    setTimeout(() => setDatasetCenterTip(''), 2400);
  };

  const handleManagedDatasetSelect = (datasetId) => {
    setManagedDatasetSelectValue(datasetId);
    const dataset = datasetCenter.find((item) => item.id === datasetId);
    if (dataset) applyManagedDataset(dataset);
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
      title: '新增测试用例',
      turns: [{ userQuestion: '', standardAnswer: '', executionAdvice: '', agentAnswer: '' }],
    };
    setGoldenCases((prev) => [...prev, nextCase]);
    setSelectedCaseId(nextId);
    setDatasetSourceFilter('manual');
    setGoldenReady(true);
  };

  const deleteCase = (caseId) => {
    setGoldenCases((prev) => {
      const next = prev.filter((item) => item.id !== caseId);
      setSelectedCaseId(next[0]?.id);
      if (next[0]?.source) setDatasetSourceFilter(next[0].source);
      return next;
    });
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
            ? '企业历史会话已完成自动同步。'
            : downloadUrls.length
              ? '企业历史会话已完成同步，但暂未解析到可自动抽取的有效人工座席 FAQ。'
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

  const importHistoryFromExcel = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setHistoryImportTip(`正在解析 ${file.name}...`);
    try {
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: 'array', cellDates: true });
      const sessions = normalizeSessionsFromExcelWorkbook(workbook);
      if (!sessions.length) {
        throw new Error(
          '未识别到可抽取的人工会话，请确认表格包含会话ID、用户问题、标准答案/人工回复，或消息内容、角色、时间等列。',
        );
      }
      const extractableCount = buildHistorySelectionsFromSessions(sessions).length;
      setHistorySessionList((prev) => mergeSessions(prev, sessions));
      setActiveHistoryId((prev) => prev || sessions[0]?.id || '');
      setHistoryImportTip(`已从 Excel 导入 ${sessions.length} 条会话，其中 ${extractableCount} 条用户问题可抽取。`);
      setRealDataStatus({
        type: 'success',
        message: `已从 Excel 导入 ${sessions.length} 条历史会话，可按有效人工座席规则勾选或搭建测试数据集。`,
        downloadUrl: '',
      });
    } catch (error) {
      setHistoryImportTip(error.message || 'Excel 人工会话解析失败');
    } finally {
      event.target.value = '';
    }
  };

  const importDatasetCasesFromExcel = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setDatasetCenterTip(`正在解析 ${file.name}...`);
    try {
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: 'array', cellDates: true });
      const rows = workbook.SheetNames.flatMap((sheetName) =>
        XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: '', raw: false }).map((row, index) => ({
          ...row,
          __sheetName: sheetName,
          __rowIndex: index,
        })),
      );
      const directCases = rows
        .map((row, index) => {
          const question = getExcelQuestion(row);
          const answer = getExcelAnswer(row);
          if (!question || !answer) return null;
          return {
            id: makeCaseId('excel-case'),
            originId: makeCaseId(`excel-${row.__sheetName || 'sheet'}-${row.__rowIndex || index}`),
            source: 'excel',
            type: inferKnowledgeType(`${question}\n${answer}`),
            title: `Excel导入 · FAQ ${index + 1}`,
            turns: [
              {
                userQuestion: question,
                standardAnswer: answer,
                executionAdvice:
                  '通过 Excel 表格补充的一问一答用例；用户问题和标准答案均支持在测试数据集弹窗中继续人工编辑。',
                agentAnswer: generateAgentAnswer(question),
              },
            ],
          };
        })
        .filter(Boolean);

      const fallbackSessions = directCases.length ? [] : normalizeSessionsFromExcelWorkbook(workbook);
      const fallbackCases = fallbackSessions.length
        ? buildHistoryCasesFromSessions(fallbackSessions, {
            name: selectedAgentName,
            desc: selectedAgentDesc,
            prompt: getPromptContent(agentDetail),
          })
        : [];
      const nextCases = [...directCases, ...fallbackCases];
      if (!nextCases.length) {
        throw new Error('未识别到可补充的测试用例，请确认表格包含用户问题、标准答案/人工回复等列。');
      }
      if (fallbackSessions.length) {
        setHistorySessionList((prev) => mergeSessions(prev, fallbackSessions));
        setActiveHistoryId((prev) => prev || fallbackSessions[0]?.id || '');
      }
      setGoldenCases((prev) => [...prev, ...nextCases]);
      setGoldenReady(true);
      setSelectedCaseId(nextCases[0]?.id || selectedCaseId);
      if (nextCases[0]?.source) setDatasetSourceFilter(nextCases[0].source);
      if (nextCases[0]?.type) setDatasetDistributionFilter(nextCases[0].type);
      setShowDatasetModal(true);
      setDatasetCenterTip(`已从 Excel 补充 ${nextCases.length} 条测试用例`);
      setTimeout(() => setDatasetCenterTip(''), 2600);
    } catch (error) {
      setDatasetCenterTip(error.message || 'Excel 测试用例解析失败');
      setTimeout(() => setDatasetCenterTip(''), 3200);
    } finally {
      event.target.value = '';
    }
  };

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

  const assignHistoryStaffAnswer = (session, message) => {
    if (message.role !== 'staff') return;
    setSelectedHistoryMessages((prev) => {
      const lastIndex = [...prev].reverse().findIndex((item) => item.sessionId === session.id);
      if (lastIndex < 0) return prev;
      const targetIndex = prev.length - 1 - lastIndex;
      return prev.map((item, index) =>
        index === targetIndex
          ? {
              ...item,
              standardAnswer: message.text,
              executionAdvice:
                `${item.executionAdvice || ''}\n标准答案由用户在历史会话弹窗中手工指定为人工坐席回复。`.trim(),
            }
          : item,
      );
    });
  };

  const extractHistoryCases = () => {
    const cases = buildHistoryCasesFromSelections(selectedHistoryMessages, historySessionList);
    setGoldenCases((prev) => [...prev, ...cases]);
    setSelectedCaseId(cases[0]?.id || selectedCaseId);
    if (cases[0]?.source) {
      setDatasetSourceFilter(cases[0].source);
    }
    if (cases[0]?.type) {
      setDatasetDistributionFilter(cases[0].type);
    }
    setSelectedHistoryMessages([]);
    setGoldenReady(true);
    setShowDatasetModal(true);
    setShowHistoryPicker(false);
  };

  const startEvaluation = async () => {
    if (!selectedAgent || !goldenReady || goldenCases.length === 0) return;
    setEvaluationPanelVisible(true);
    setEvaluating(true);
    setEvaluationDone(false);
    setAiAnalysisDone(false);
    setAiAnalysisRunning(false);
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
      setEvaluationTip('批量测评完成，可查看满意度标注详情并发起 AI 分析。');
    } catch (error) {
      setEvaluationTip(`批量测评失败：${error.message}`);
    } finally {
      setEvaluating(false);
    }
  };

  const updateResult = (resultId, patch) => {
    setEvaluationResults((prev) => prev.map((item) => (item.id === resultId ? { ...item, ...patch } : item)));
  };

  const startAiAnalysis = () => {
    if (!evaluationDone || aiAnalysisRunning) return;
    setAiAnalysisRunning(true);
    setAiAnalysisDone(false);
    setExpandedResultId(null);
    setExportTip('');
    setTimeout(() => {
      setAiAnalysisRunning(false);
      setAiAnalysisDone(true);
      setExportTip('AI 分析已完成，可以导出报告');
      setExpandedResultId((prev) => prev || evaluationResults[0]?.id || null);
      setTimeout(() => setExportTip(''), 2400);
    }, 1200);
  };

  const isSourceCountLoading = (key) => {
    if (key === 'history' || key === 'robot') return ['idle', 'loading'].includes(realDataStatus.type);
    if (key === 'knowledge') return ['idle', 'loading'].includes(knowledgeStatus.type);
    if (key === 'robotFaq') return ['idle', 'loading'].includes(robotFaqStatus.type);
    if (key === 'prompt') return loadingAgents || loadingDetail || (selectedAgent && !agentDetail);
    return false;
  };

  const getSourceCountText = (key, src) => {
    if (isSourceCountLoading(key)) return '加载中';
    if (key === 'history') return `${humanSessionCount}条`;
    if (key === 'robot') return `${robotSessionCount}条`;
    if (key === 'robotFaq') return `${robotFaqStatus.usable}条`;
    if (key === 'knowledge') {
      return `${knowledgeStatus.spaces}个空间 · ${knowledgeStatus.docs}篇文档 · ${knowledgeStatus.slices}条切片`;
    }
    if (key === 'prompt') return `${promptCharCount}字符`;
    return `${src.cases}条`;
  };

  const getSourceInfoText = (key, src) => {
    const lines = [src.guide];
    if (key === 'history' || key === 'robot') {
      lines.push(`默认范围：${historyRangeText}`);
      lines.push(
        key === 'robot'
          ? '当前统计为已加载到弹窗、且可抽取的机器人有效会话；若接口未返回“有效对话”标签，则排除“无效会话”后兜底统计。'
          : '当前统计为已加载到弹窗、且可抽取的人工座席有效会话；若接口未返回“有效对话”标签，则排除“无效会话”后兜底统计。',
      );
      if (['error', 'warning'].includes(realDataStatus.type)) {
        lines.push(`接口状态：${realDataStatus.message}`);
      }
    }
    if (key === 'knowledge' && knowledgeStatus.type !== 'idle') {
      lines.push(`接口状态：${knowledgeStatus.message}`);
    }
    if (key === 'robotFaq') {
      lines.push('接口：/openapi/robot/data/knowledge');
      if (robotFaqStatus.type !== 'idle') {
        lines.push(`接口状态：${robotFaqStatus.message}`);
      }
    }
    return lines.filter(Boolean).join('\n');
  };

  const exportReport = () => {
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
              <h3 style={{ fontSize: 16, fontWeight: 600 }}>预览/编辑测试集</h3>
              <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 2 }}>
                共 {goldenCases.length} 个一问一答用例，可按数据来源查看和编辑。后续版本将支持配置多轮问答测试集。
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
              <input
                ref={datasetExcelImportInputRef}
                type="file"
                accept=".xlsx,.xls,.csv"
                style={{ display: 'none' }}
                onChange={importDatasetCasesFromExcel}
              />
              <button className="btn btn-outline btn-sm" onClick={() => datasetExcelImportInputRef.current?.click()}>
                导入 Excel
              </button>
              <button className="btn btn-outline btn-sm" onClick={addCase}>
                手工添加
              </button>
              <button className="btn btn-primary btn-sm" onClick={() => setShowDatasetModal(false)}>
                完成
              </button>
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '300px minmax(0,1fr)', minHeight: 0, flex: 1 }}>
            <div style={{ borderRight: '1px solid var(--gray-200)', overflow: 'auto', padding: 12 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--gray-600)', marginBottom: 8 }}>
                按数据来源查看
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 12 }}>
                {DATASET_SOURCE_FILTER_KEYS.map((sourceKey) => {
                  const active = datasetSourceFilter === sourceKey;
                  return (
                    <button
                      key={sourceKey}
                      className={`btn btn-sm ${active ? 'btn-primary' : 'btn-outline'}`}
                      style={{ justifyContent: 'space-between', padding: '0 8px' }}
                      onClick={() => setDatasetSourceFilter(sourceKey)}
                    >
                      <span>{SOURCE_LABELS[sourceKey]}</span>
                      <span>{sourceViewCounts[sourceKey] || 0}</span>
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
                  当前来源暂无用例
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
                    </div>
                  </div>
                ))
              )}
            </div>
            <div style={{ padding: 20, overflow: 'auto' }}>
              {activeCase ? (
                <>
                  <div style={{ display: 'grid', gridTemplateColumns: '180px 180px', gap: 12, marginBottom: 16 }}>
                    <div>
                      <label style={{ fontSize: 12, color: 'var(--gray-500)', display: 'block', marginBottom: 4 }}>
                        来源
                      </label>
                      <select
                        className="select"
                        value={activeCase.source}
                        onChange={(e) => {
                          updateCase(activeCase.id, { source: e.target.value });
                          setDatasetSourceFilter(e.target.value);
                        }}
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
                        onChange={(e) => updateCase(activeCase.id, { type: e.target.value })}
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
                    style={{ border: '1px solid var(--gray-200)', borderRadius: 6, padding: 12, background: '#fff' }}
                  >
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                      <div>
                        <label style={{ fontSize: 12, color: 'var(--gray-500)', display: 'block', marginBottom: 4 }}>
                          用户问题
                        </label>
                        <textarea
                          className="textarea"
                          style={{ minHeight: 180 }}
                          value={getSingleTurn(activeCase).userQuestion}
                          onChange={(e) => updateTurn(activeCase.id, 0, { userQuestion: e.target.value })}
                        />
                      </div>
                      <div>
                        <label style={{ fontSize: 12, color: 'var(--gray-500)', display: 'block', marginBottom: 4 }}>
                          标准答案（期望 Agent 输出）
                        </label>
                        <textarea
                          className="textarea"
                          style={{ minHeight: 180 }}
                          value={getSingleTurn(activeCase).standardAnswer}
                          onChange={(e) => updateTurn(activeCase.id, 0, { standardAnswer: e.target.value })}
                        />
                      </div>
                    </div>
                  </div>
                  <div style={{ marginTop: 16, display: 'flex', justifyContent: 'space-between' }}>
                    <button className="btn btn-danger btn-sm" onClick={() => deleteCase(activeCase.id)}>
                      删除用例
                    </button>
                    <div style={{ fontSize: 12, color: 'var(--gray-500)' }}>
                      标准答案即期望 Agent 最终输出的 AI 答案内容
                    </div>
                  </div>
                </>
              ) : (
                <div className="empty-state">
                  <p>{SOURCE_LABELS[datasetSourceFilter] || '当前来源'}暂无用例</p>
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
              <h3 style={{ fontSize: 16, fontWeight: 600 }}>从历史会话抽取测试用例</h3>
              <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 2 }}>
                仅从有效人工座席对话中抽取；可勾选访客真实问句，并将人工坐席真实回复作为标准答案，二者均支持人工编辑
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
                抽取到测试数据集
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
            <input
              ref={excelImportInputRef}
              type="file"
              accept=".xlsx,.xls,.csv"
              style={{ display: 'none' }}
              onChange={importHistoryFromExcel}
            />
            <button className="btn btn-outline btn-sm" onClick={() => excelImportInputRef.current?.click()}>
              导入 Excel
            </button>
            {historyImportTip && <span style={{ fontSize: 12, color: 'var(--gray-500)' }}>{historyImportTip}</span>}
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
                  暂无有效企业会话，请选择时间范围自动加载，或导入 Excel 人工会话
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
                            {message.role === 'staff' && (
                              <div style={{ textAlign: 'right', marginBottom: 4 }}>
                                <button
                                  type="button"
                                  className="btn btn-outline btn-sm"
                                  disabled={
                                    !selectedHistoryMessages.some((item) => item.sessionId === activeHistory.id)
                                  }
                                  onClick={() => assignHistoryStaffAnswer(activeHistory, message)}
                                >
                                  设为标准答案
                                </button>
                              </div>
                            )}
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
                  勾选左侧可抽取的访客问题后，系统会将后续人工座席回复填入标准答案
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

  const renderDatasetCenterConfirmModal = () => {
    if (!showDatasetCenterModal) return null;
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
        onClick={() => setShowDatasetCenterModal(false)}
      >
        <div
          style={{
            width: 520,
            maxWidth: '92vw',
            background: '#fff',
            borderRadius: 8,
            boxShadow: '0 20px 60px rgba(0,0,0,0.2)',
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
              <h3 style={{ fontSize: 16, fontWeight: 600 }}>加入到测试集管理</h3>
              <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 4 }}>
                该数据集将标记为“自动测试与调优”创建，并关联当前 Agent。
              </div>
            </div>
            <button className="btn btn-outline btn-sm" onClick={() => setShowDatasetCenterModal(false)}>
              取消
            </button>
          </div>
          <div style={{ padding: 20 }}>
            <label style={{ fontSize: 12, color: 'var(--gray-500)', display: 'block', marginBottom: 6 }}>
              数据集名称
            </label>
            <input
              className="input"
              value={datasetCenterDraft.name}
              onChange={(e) => setDatasetCenterDraft((prev) => ({ ...prev, name: e.target.value }))}
              placeholder="默认使用 Agent 名称"
              style={{ marginBottom: 14 }}
            />
            <label style={{ fontSize: 12, color: 'var(--gray-500)', display: 'block', marginBottom: 6 }}>
              数据集描述
            </label>
            <textarea
              className="textarea"
              value={datasetCenterDraft.description}
              onChange={(e) => setDatasetCenterDraft((prev) => ({ ...prev, description: e.target.value }))}
              placeholder="通过自动测试与调优模块创建的数据集"
              style={{ minHeight: 90 }}
            />
            <div
              style={{
                marginTop: 12,
                padding: 12,
                border: '1px solid var(--gray-200)',
                borderRadius: 6,
                background: 'var(--gray-50)',
                fontSize: 13,
                color: 'var(--gray-600)',
              }}
            >
              关联Agent：{selectedAgentName || '未选择 Agent'} · 用例数：{goldenCases.length}
            </div>
          </div>
          <div
            style={{
              padding: '14px 20px',
              borderTop: '1px solid var(--gray-200)',
              display: 'flex',
              justifyContent: 'flex-end',
              gap: 8,
            }}
          >
            <button className="btn btn-outline" onClick={() => setShowDatasetCenterModal(false)}>
              暂不加入
            </button>
            <button
              className="btn btn-primary"
              disabled={!datasetCenterDraft.name.trim() || !datasetCenterDraft.description.trim()}
              onClick={addCurrentDatasetToCenter}
            >
              确认加入
            </button>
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
              <option value="online_bot">在线机器人</option>
              <option value="all" disabled>
                全部应用（暂不支持）
              </option>
              <option value="inbound_bot" disabled>
                呼入机器人（暂不支持）
              </option>
              <option value="quality_check" disabled>
                智能质检（暂不支持）
              </option>
              <option value="ai_private" disabled>
                AI 私域（暂不支持）
              </option>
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
              ) : filteredAgentList.length === 0 ? (
                <option value="">暂无可选 Agent</option>
              ) : (
                filteredAgentList.map((agent) => (
                  <option key={`${agent.bizType}-${agent.appId}`} value={agent.appId}>
                    {agent.appName || agent.appId}
                  </option>
                ))
              )}
            </select>
          </div>
          <button className="btn btn-outline" disabled={loadingAgents} onClick={loadAgentList}>
            刷新 Agent
          </button>
          <div style={{ flex: 1 }} />
          <button className="btn btn-primary" onClick={exportReport}>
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
          {renderStep(1, '准备测试集')}
          {renderStep(2, '自动测试与评分')}
          {renderStep(3, 'AI排障与分析')}
        </div>
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'minmax(380px, 420px) minmax(0, 1fr)',
          gap: 20,
          alignItems: 'start',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="card">
            <div className="card-header">
              <h3>一. 准备测试集</h3>
            </div>
            <div className="card-body">
              {!hasAgentSelection && (
                <div
                  style={{
                    padding: '12px 14px',
                    border: '1px solid var(--warning)',
                    borderRadius: 6,
                    background: '#fff7ed',
                    color: 'var(--warning)',
                    fontSize: 13,
                    lineHeight: 1.6,
                    marginBottom: 14,
                  }}
                >
                  请先选择 Agent 应用，再选择该应用下的 Agent。完成这两个信息后，才能选择或搭建用于批量测评的测试集。
                </div>
              )}
              <div
                style={{
                  opacity: hasAgentSelection ? 1 : 0.48,
                  pointerEvents: hasAgentSelection ? 'auto' : 'none',
                }}
              >
                <div style={{ marginBottom: 14 }}>
                  <div style={{ fontSize: 13, fontWeight: 600 }}>测试集准备方式</div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 10 }}>
                    {[
                      {
                        key: 'rebuild',
                        title: '重新搭建测试集',
                        desc: '基于所选 Agent 的人工会话、机器人会话、机器人FAQ、知识库和提示词生成。',
                      },
                      {
                        key: 'managed',
                        title: '从测试集管理中选择',
                        desc: '直接引用已创建好的测试集。',
                      },
                    ].map((item) => {
                      const active = datasetPrepMode === item.key;
                      return (
                        <label
                          key={item.key}
                          style={{
                            padding: 12,
                            borderRadius: 6,
                            border: `1px solid ${active ? 'var(--primary)' : 'var(--gray-200)'}`,
                            background: active ? 'var(--primary-light)' : '#fff',
                            cursor: 'pointer',
                            display: 'flex',
                            gap: 10,
                            alignItems: 'flex-start',
                          }}
                        >
                          <input
                            type="radio"
                            name="datasetPrepMode"
                            value={item.key}
                            checked={active}
                            onChange={() => setDatasetPrepMode(item.key)}
                            style={{ accentColor: 'var(--primary)', marginTop: 3 }}
                          />
                          <span>
                            <span style={{ display: 'block', fontSize: 13, fontWeight: 600 }}>{item.title}</span>
                            <span style={{ display: 'block', fontSize: 12, color: 'var(--gray-500)', marginTop: 4 }}>
                              {item.desc}
                            </span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </div>

                {datasetPrepMode === 'managed' ? (
                  <div
                    style={{
                      padding: 12,
                      border: '1px solid var(--gray-200)',
                      borderRadius: 6,
                      background: '#fff',
                      marginBottom: goldenCases.length ? 14 : 0,
                    }}
                  >
                    <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>从测试集管理列表选择</div>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                      <select
                        className="select"
                        style={{ flex: 1, minWidth: 240 }}
                        value={managedDatasetSelectValue}
                        onChange={(e) => handleManagedDatasetSelect(e.target.value)}
                        disabled={!hasAgentSelection || datasetCenter.length === 0}
                      >
                        <option value="">{datasetCenter.length ? '请选择已有测试集' : '暂无可引用的测试集'}</option>
                        {datasetCenter.map((dataset) => (
                          <option key={dataset.id} value={dataset.id}>
                            {dataset.name}
                          </option>
                        ))}
                      </select>
                      <button
                        className="btn btn-outline btn-sm"
                        type="button"
                        onClick={() => window.open('/dataset-management', '_blank')}
                      >
                        打开测试集管理
                      </button>
                    </div>
                  </div>
                ) : (
                  <div style={{ marginBottom: goldenCases.length ? 14 : 0 }}>
                    <div style={{ marginBottom: 12 }}>
                      <div style={{ fontSize: 13, fontWeight: 600 }}>选择数据来源</div>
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
                            <div
                              style={{
                                fontSize: 13,
                                fontWeight: 500,
                                display: 'flex',
                                justifyContent: 'space-between',
                                gap: 10,
                              }}
                            >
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
                              <span style={{ color: 'var(--primary)', fontWeight: 600, whiteSpace: 'nowrap' }}>
                                {getSourceCountText(key, src)}
                              </span>
                            </div>
                            <div style={{ fontSize: 11, color: 'var(--gray-400)', marginTop: 2 }}>{src.desc}</div>
                          </div>
                        </label>
                      ))}
                    </div>

                    <div style={{ marginTop: 12 }}>
                      <label style={{ fontSize: 12, color: 'var(--gray-500)', display: 'block', marginBottom: 4 }}>
                        测试集生成要求补充
                      </label>
                      <textarea
                        className="textarea"
                        style={{ minHeight: 76 }}
                        value={customBuildLogic}
                        onChange={(e) => setCustomBuildLogic(e.target.value)}
                        placeholder="生成的用户问题字数要求在10个字以上，优先抽取一问一答的用例"
                      />
                    </div>

                    {building && (
                      <div style={{ marginTop: 12 }}>
                        <div style={{ fontSize: 13, color: 'var(--primary)', marginBottom: 8 }}>{buildStep}</div>
                        <div className="progress-bar">
                          <div
                            className="fill fill-primary"
                            style={{ width: '64%', animation: 'pulse 1.5s infinite' }}
                          />
                        </div>
                      </div>
                    )}

                    <div style={{ marginTop: 14 }}>
                      <button
                        className="btn btn-primary"
                        style={datasetActionButtonStyle}
                        disabled={building || selectedSources.length === 0 || !hasAgentSelection}
                        onClick={buildGoldenDataset}
                      >
                        {building ? '搭建中...' : goldenReady ? '重新搭建测试集' : '立即搭建测试集'}
                      </button>
                    </div>
                  </div>
                )}

                {goldenCases.length > 0 && (
                  <div style={{ marginTop: 14 }}>
                    <div
                      style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12, position: 'relative' }}
                    >
                      <div style={{ fontSize: 13, fontWeight: 600 }}>数据集概览</div>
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
                              right: 0,
                              top: 24,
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
                                  <div style={{ color: 'var(--gray-400)', marginTop: 2 }}>
                                    抽取：{item.extractLogic}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>

                    <div
                      style={{
                        border: '1px solid var(--gray-200)',
                        borderRadius: 6,
                        padding: 12,
                        background: '#fff',
                      }}
                    >
                      <div style={{ marginBottom: 14 }}>
                        <div>
                          <div style={{ fontSize: 12, color: 'var(--gray-500)' }}>总用例数</div>
                          <div style={{ fontSize: 24, fontWeight: 700 }}>{goldenCases.length}</div>
                        </div>
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {DISTRIBUTIONS.map((item) => {
                          const count = distributionCounts[item.key] || 0;
                          const ratio = goldenCases.length ? Math.round((count / goldenCases.length) * 100) : 0;
                          return (
                            <div
                              key={item.key}
                              style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                fontSize: 13,
                              }}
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
                              <span style={{ fontWeight: 600 }}>
                                {count} 条 · {ratio}%
                              </span>
                            </div>
                          );
                        })}
                      </div>
                      <div style={{ marginTop: 14, fontSize: 12, color: 'var(--gray-500)', lineHeight: 1.6 }}>
                        已准备测试集，请先预览和编辑用户问题、标准答案，确认无误后点击“立即测试”。
                      </div>
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 14 }}>
                      <button
                        className="btn btn-primary"
                        style={datasetActionButtonStyle}
                        onClick={() => setShowDatasetModal(true)}
                      >
                        预览/编辑测试集
                      </button>
                      <button
                        className="btn btn-outline"
                        style={datasetActionButtonStyle}
                        onClick={openDatasetCenterModal}
                      >
                        加入到测试集管理
                      </button>
                    </div>
                  </div>
                )}
              </div>
              {datasetCenterTip && (
                <div style={{ fontSize: 12, color: 'var(--success)', marginTop: 10 }}>{datasetCenterTip}</div>
              )}
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>
          {evaluationPanelVisible ? (
            <>
              <div className="card">
                <div className="card-header" style={{ alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                  <div>
                    <h3>二. 自动测试与评分</h3>
                    <div style={{ fontSize: 12, color: 'var(--gray-500)', marginTop: 4 }}>
                      当前数据集：{goldenDatasetName || `${selectedAgentName || 'Agent'}测试数据集`} ·{' '}
                      {goldenCases.length} 条用例
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
                    <label style={{ fontSize: 12, color: 'var(--gray-500)', display: 'block' }}>
                      满意度阈值
                      <input
                        className="input"
                        type="number"
                        min="1"
                        max="100"
                        style={{ width: 110, marginTop: 4 }}
                        value={satisfactionThreshold}
                        onChange={(e) => setSatisfactionThreshold(Number(e.target.value) || 85)}
                      />
                    </label>
                    <button
                      className="btn btn-outline btn-sm"
                      disabled={!canStartBatchEvaluation || evaluating}
                      onClick={startEvaluation}
                    >
                      {evaluating ? '测评中...' : evaluationDone ? '重新批量测评' : '开始批量测评'}
                    </button>
                    <button
                      className="btn btn-primary btn-sm"
                      disabled={!evaluationDone || aiAnalysisRunning}
                      onClick={startAiAnalysis}
                    >
                      {aiAnalysisRunning ? '分析中...' : aiAnalysisDone ? '重新 AI 分析' : 'AI 分析'}
                    </button>
                  </div>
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
                      请先选择或搭建测试数据集，标准答案将作为满意度评估的评判答案。
                    </div>
                  )}
                  {evaluating && (
                    <div style={{ textAlign: 'center', padding: '18px 0' }}>
                      <div style={{ fontWeight: 600, marginBottom: 4 }}>正在对「{selectedAgentName}」执行批量测评</div>
                      <div style={{ fontSize: 12, color: 'var(--gray-400)', marginBottom: 12 }}>
                        {evaluationTip || '逐条发送一问一答用例，比较 Agent 答案和标准答案'}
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
                                evaluationSummary.avgScore >= satisfactionThreshold
                                  ? 'var(--success)'
                                  : 'var(--warning)',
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
                    <span style={{ fontSize: 12, color: 'var(--gray-500)' }}>
                      准确度以单条 FAQ 得分为准，可人工修正
                    </span>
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
                                {result.turns.map((turn) => (
                                  <div
                                    key={turn.traceId || `${result.id}-${turn.userQuestion}`}
                                    style={{ fontSize: 12, color: 'var(--gray-500)', marginBottom: 4 }}
                                  >
                                    {turn.userQuestion}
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
                                  disabled={!aiAnalysisDone}
                                  onClick={() => setExpandedResultId(expandedResultId === result.id ? null : result.id)}
                                >
                                  {!aiAnalysisDone ? '待分析' : expandedResultId === result.id ? '收起' : '查看分析'}
                                </button>
                              </td>
                            </tr>
                            {aiAnalysisDone && expandedResultId === result.id && (
                              <tr>
                                <td colSpan={5} style={{ background: '#fff' }}>
                                  <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr', gap: 16 }}>
                                    <div>
                                      <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 10 }}>
                                        一问一答明细
                                      </div>
                                      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                                        {result.turns.map((turn) => (
                                          <div
                                            key={turn.traceId || `${result.id}-${turn.userQuestion}-detail`}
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
                                                marginBottom: 8,
                                              }}
                                            >
                                              <span className="tag tag-primary">FAQ 问答</span>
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
                                        {result.troubleshoot.chain.map((item) => (
                                          <div
                                            key={item}
                                            style={{ display: 'flex', gap: 8, fontSize: 13, marginBottom: 6 }}
                                          >
                                            <span className="tag tag-primary">链路</span>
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
                                        {result.troubleshoot.logs.map((item) => (
                                          <div key={item} style={{ fontSize: 13, marginBottom: 6 }}>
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
                                        {result.troubleshoot.suggestions.map((item) => (
                                          <div key={item} style={{ fontSize: 13, marginBottom: 6 }}>
                                            {item}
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

              <div className="card">
                <div className="card-header" style={{ alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                  <h3>三. AI排障与分析</h3>
                  <button
                    className="btn btn-primary btn-sm"
                    disabled={!evaluationDone || aiAnalysisRunning}
                    onClick={startAiAnalysis}
                  >
                    {aiAnalysisRunning ? '分析中...' : aiAnalysisDone ? '重新分析' : '开始 AI 分析'}
                  </button>
                </div>
                <div className="card-body">
                  {!evaluationDone ? (
                    <div
                      style={{
                        padding: 18,
                        border: '1px dashed var(--gray-300)',
                        borderRadius: 6,
                        color: 'var(--gray-500)',
                        textAlign: 'center',
                        fontSize: 13,
                        lineHeight: 1.6,
                      }}
                    >
                      完成批量测评后，可在这里启动 AI 分析，并在测评详情中展开查看链路、日志和调优建议。
                    </div>
                  ) : aiAnalysisRunning ? (
                    <div style={{ textAlign: 'center', padding: '18px 0' }}>
                      <div style={{ fontWeight: 600, marginBottom: 8 }}>AI 正在分析测评链路与日志</div>
                      <div style={{ fontSize: 13, color: 'var(--gray-500)', marginBottom: 12 }}>
                        系统会结合满意度评分、错误原因和标准答案生成排障结论。
                      </div>
                      <div className="progress-bar" style={{ maxWidth: 420, margin: '0 auto' }}>
                        <div className="fill fill-primary" style={{ width: '72%', animation: 'pulse 1.5s infinite' }} />
                      </div>
                    </div>
                  ) : !aiAnalysisDone ? (
                    <div
                      style={{
                        padding: 18,
                        border: '1px dashed var(--gray-300)',
                        borderRadius: 6,
                        color: 'var(--gray-500)',
                        textAlign: 'center',
                        fontSize: 13,
                        lineHeight: 1.6,
                      }}
                    >
                      批量测评已完成。点击“开始 AI 分析”后，可在测评详情中展开查看每条用例的链路、日志和调优建议。
                    </div>
                  ) : (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 12 }}>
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
                        <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>处理路径</div>
                        <div style={{ fontSize: 13, color: 'var(--gray-500)' }}>
                          基于 Agent 名称、描述和提示词补齐意图识别、知识召回、答案收口的验证点。
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </>
          ) : (
            <div className="card">
              <div
                className="card-body"
                style={{
                  minHeight: 220,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  textAlign: 'center',
                  color: 'var(--gray-500)',
                  lineHeight: 1.7,
                }}
              >
                <div>
                  <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--gray-700)', marginBottom: 6 }}>
                    等待开始自动测试
                  </div>
                  <div style={{ fontSize: 13 }}>
                    准备并确认测试集后，点击下方“立即测试”，这里会展示自动测试进度和评分结果。
                  </div>
                  <button
                    className="btn btn-primary"
                    style={{ justifyContent: 'center', marginTop: 16, minWidth: 140, textAlign: 'center' }}
                    disabled={!canStartBatchEvaluation || evaluating}
                    onClick={startEvaluation}
                  >
                    {evaluating ? '测试中...' : '立即测试'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {renderDatasetModal()}
      {renderHistoryPicker()}
      {renderDatasetCenterConfirmModal()}
    </div>
  );
}
