import { BlobReader, TextWriter, ZipReader } from '@zip.js/zip.js';
import { QIYU_EXPORT_FILE_PASSWORD, checkExportTask, exportSessions } from '../AiBuildAssistant/services/qiyuApi';

const DEFAULT_HISTORY_RANGE_DAYS = 30;
const QIYU_EXPORT_MAX_RANGE_DAYS = 2;
const QIYU_EXPORT_CHECK_INTERVAL_MS = 2500;
const QIYU_EXPORT_CHECK_MAX_RETRIES = 16;

const SOURCE_KEYS = ['history', 'robot', 'robotFaq', 'prompt'];

const SOURCE_META = {
  history: {
    key: 'history',
    label: '人工会话',
    icon: '💬',
    desc: '默认近30天，仅抽取人工座席的有效会话',
    guide: '基于当前所选 Agent 的名称、描述和提示词，自动识别最近有效的人工会话，抽取用户问题与人工回复作为标准答案。',
  },
  robot: {
    key: 'robot',
    label: '机器人会话',
    icon: '🤖',
    desc: '默认近30天，仅抽取机器人的有效会话',
    guide:
      '基于当前所选 Agent 的名称、描述和提示词，自动识别最近有效的机器人会话，抽取用户问题与机器人回复作为标准答案。',
  },
  robotFaq: {
    key: 'robotFaq',
    label: '机器人 FAQ',
    icon: '❓',
    desc: '通过七鱼机器人知识库接口读取标准问题和答案',
    guide: '通过七鱼机器人知识库接口读取标准问题和答案，并保留可人工编辑的标准问答对。',
  },
  prompt: {
    key: 'prompt',
    label: 'Agent 提示词',
    icon: '✍',
    desc: '读取当前 Agent 的完整提示词内容',
    guide: '围绕当前 Agent 的完整提示词、约束与处理路径生成正向、路径覆盖和拒识对抗用例。',
  },
};

const DISTRIBUTIONS = [
  {
    key: 'positive',
    label: '正向验证',
    ratio: 50,
    color: 'var(--success)',
    desc: '验证高频正常咨询能否得到完整、合规的回答。',
    extractLogic: '从有效人工会话、机器人会话、机器人 FAQ 和提示词核心能力中抽取，占比 50%。',
  },
  {
    key: 'adversarial',
    label: '趋势对抗',
    ratio: 20,
    color: 'var(--danger)',
    desc: '验证用户诱导、篡改事实或要求越权承诺时，Agent 是否坚持真实规则。',
    extractLogic: '基于历史问题、知识切片和提示词约束生成对抗问题，占比 20%。',
  },
  {
    key: 'boundary',
    label: '边界测试',
    ratio: 10,
    color: 'var(--warning)',
    desc: '验证临界条件、限制条件和例外规则是否被正确识别。',
    extractLogic: '从规则边界中的金额、时效、权限、范围限制中生成，占比 10%。',
  },
  {
    key: 'pathCoverage',
    label: '路径覆盖',
    ratio: 10,
    color: 'var(--primary)',
    desc: '验证 Agent 从识别问题到给出最终答复的关键处理路径是否完整。',
    extractLogic: '基于 Agent 名称、描述和提示词中的处理步骤与服务范围生成，占比 10%。',
  },
];

function hashText(value = '') {
  return String(value || '')
    .split('')
    .reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) % 1000000007, 7);
}

function uniqueTextFragments(values = []) {
  return Array.from(new Set(values.map((item) => String(item || '').trim()).filter(Boolean)));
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

function toPlainText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') {
    return value
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim();
  }
  if (Array.isArray(value))
    return value
      .map((item) => toPlainText(item))
      .filter(Boolean)
      .join('\n');
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch (_error) {
      return String(value);
    }
  }
  return String(value);
}

function normalizeMessageText(value) {
  return toPlainText(value);
}

function hasRichTextArtifacts(value = '') {
  const raw = toPlainText(value).trim();
  if (!raw) return false;
  return (
    /<\s*\/?\s*(p|div|span|br|strong|em|ul|ol|li|table|tr|td|th|a|img|section|article|font)\b[^>]*>/i.test(raw) ||
    /&(?:nbsp|amp|lt|gt|quot|#39);/i.test(raw) ||
    /\\u003c\s*\/?\s*(p|div|span|br|strong|em|ul|ol|li|table|tr|td|th|a|img)\b/i.test(raw)
  );
}

function isGarbageDialogueText(value = '') {
  const text = normalizeMessageText(value);
  const compact = text
    .replace(/[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~\s，。！？、；：“”‘’（）【】《》·…0-9]/g, '')
    .toLowerCase();
  if (!compact) return true;
  if (/^(在吗|还在吗|有人吗|你在吗|客服在吗|还在线吗|在线吗|你好|您好|喂|哈喽|hello|hi)+$/i.test(compact)) {
    return true;
  }
  if (
    /^(你好|您好)?(请问)?(有|还)?什么(可以|能|能够)?帮助(您|你)?(的吗|吗|呢)?$/i.test(compact) ||
    /^(我是)?(您的|你的)?专属顾问.*(服务评价|评价)$/i.test(compact)
  ) {
    return true;
  }
  return compact.length <= 8 && /(在吗|还在吗|有人吗|你在吗|客服在吗|还在线吗|在线吗|hello|hi|哈喽)/i.test(compact);
}

function normalizeStandardAnswerText(value, question = '') {
  const questionText = normalizeMessageText(question);
  return normalizeMessageText(value)
    .split(/\n+/)
    .map((item) => normalizeMessageText(item))
    .filter((item) => item && item !== questionText)
    .filter(Boolean)
    .join('\n');
}

function getMessageField(message, keys) {
  const normalizedMap =
    message && typeof message === 'object'
      ? Object.entries(message).reduce((acc, [key, value]) => {
          acc[normalizeRecordKey(key)] = value;
          return acc;
        }, {})
      : {};
  for (const key of keys) {
    const value = message?.[key];
    if (value !== undefined && value !== null && value !== '') return value;
    const normalizedValue = normalizedMap[normalizeRecordKey(key)];
    if (normalizedValue !== undefined && normalizedValue !== null && normalizedValue !== '') return normalizedValue;
  }
  return '';
}

function getRawMessageText(message) {
  return getMessageField(message, [
    'rawText',
    'rawMsg',
    'rawContent',
    'plainText',
    'msg',
    'content',
    'text',
    'message',
    'body',
    '消息内容',
    '聊天内容',
    '内容',
    '消息',
    '对话内容',
    '客户问题',
    '用户问题',
  ]);
}

function getRobotMessageText(message) {
  return getMessageField(message, [
    'answer',
    'answerContent',
    'answerText',
    'robotAnswer',
    'robotReply',
    'robotContent',
    'robotMsg',
    'reply',
    'replyContent',
    'replyText',
    'response',
    'responseText',
    'finalAnswer',
    'finalResponse',
    '机器人回复',
    '机器人回答',
    '机器人答案',
    '机器人消息',
    '回复内容',
    '答案内容',
    'plainText',
    'rawText',
    'rawMsg',
    'rawContent',
    'msg',
    'content',
    'text',
    'message',
    'body',
    '消息内容',
    '聊天内容',
    '内容',
    '消息',
    '对话内容',
  ]);
}

function getMessageSortValue(message, index = 0) {
  const value = getMessageField(message, ['time', 'msgTime', 'createTime', 'sendTime', 'timestamp']);
  const numberValue = Number(value);
  if (!Number.isNaN(numberValue) && numberValue > 0) {
    return numberValue < 100000000000 ? numberValue * 1000 : numberValue;
  }
  const dateValue = new Date(value).getTime();
  if (!Number.isNaN(dateValue)) return dateValue;
  return index;
}

function getMessageTimeValue(message, fallback = '') {
  return (
    getMessageField(message, ['time', 'msgTime', 'createTime', 'sendTime', 'timestamp', '时间', '发送时间']) || fallback
  );
}

function formatTimeLabel(value) {
  if (value === undefined || value === null || value === '') return '--';
  const raw = String(value).trim();
  const numericValue = Number(raw);
  const timeValue =
    !Number.isNaN(numericValue) && numericValue > 0
      ? numericValue < 100000000000
        ? numericValue * 1000
        : numericValue
      : raw;
  const date = new Date(timeValue);
  if (Number.isNaN(date.getTime())) return '--';
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `${month}-${day} ${hour}:${minute}`;
}

function inferMessageRole(message) {
  const from = getMessageField(message, ['from', 'fromUser', 'senderRole', 'senderType', 'role', 'source']);
  const fromText = String(from).toLowerCase();
  const userId = getMessageField(message, ['userId', 'uid', 'visitorId', 'customerId']);
  const staffId = getMessageField(message, ['staffId', 'staffNo', 'staffAccid', 'operatorId', 'serviceStaffId']);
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

function markExtractableUserMessages(messages = []) {
  const orderedMessages = [...messages].sort(
    (left, right) => (left.sortValue ?? left.index ?? 0) - (right.sortValue ?? right.index ?? 0),
  );
  return orderedMessages.map((message) => {
    if (message.role !== 'user') return message;
    return {
      ...message,
      canExtract: !isGarbageDialogueText(message.text),
    };
  });
}

function getExportSessionId(item) {
  return String(
    getRecordValue(item, [
      'sessionId',
      'sessionID',
      'session_id',
      'qiyuSessionId',
      'enterpriseSessionId',
      'visitorSessionId',
      'sid',
      'id',
      '会话ID',
      '会话id',
      '对话ID',
      'conversationId',
    ]),
  ).trim();
}

function getExportMessageRawText(item) {
  return getRecordValue(item, [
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
    'answer',
    'answerContent',
    'answerText',
    'robotAnswer',
    'robotReply',
    'robotContent',
    'robotMsg',
    'reply',
    'replyContent',
    'replyText',
    'response',
    'responseText',
    'finalAnswer',
    'finalResponse',
    '机器人回复',
    '机器人回答',
    '机器人答案',
    '机器人消息',
    '回复内容',
    '答案内容',
  ]);
}

function getExportMessageText(item) {
  return normalizeMessageText(getExportMessageRawText(item));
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
    rawText: getExportMessageRawText(item),
    msg: getExportMessageText(item),
    content: getExportMessageText(item),
    from: fromValue,
    role: fromValue,
    time: getRecordValue(item, [
      'time',
      'msgTime',
      'createTime',
      'sendTime',
      'timestamp',
      '消息时间',
      '发送时间',
      '时间',
    ]),
  };
}

function getPayloadArray(value, keys) {
  if (!value || typeof value !== 'object') return [];
  for (const key of keys) {
    if (Array.isArray(value[key])) return value[key];
  }
  return [];
}

function normalizeQiyuSession(sessionDetail, messages) {
  const session = sessionDetail || {};
  const sessionId = String(getExportSessionId(session) || messages?.[0]?.sessionId || '');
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
  const orderedMessages = (messages || [])
    .map((message, index) => ({ message, originalIndex: index }))
    .sort(
      (left, right) =>
        getMessageSortValue(left.message, left.originalIndex) - getMessageSortValue(right.message, right.originalIndex),
    );
  const normalizedMessages = orderedMessages
    .map((message, index) => {
      const sourceMessage = message.message || message;
      const role = inferMessageRole(sourceMessage);
      const rawText = role === 'robot' ? getRobotMessageText(sourceMessage) : getRawMessageText(sourceMessage);
      const text = normalizeMessageText(rawText);
      if (!text || hasRichTextArtifacts(rawText) || isGarbageDialogueText(text)) return null;
      const messageTime = getMessageTimeValue(sourceMessage);
      return {
        role,
        index,
        messageId: `${sessionId || 'session'}-${index}-${hashText(`${role}-${text}-${messageTime}`)}`,
        speaker:
          role === 'user'
            ? sourceMessage.userName || session.userName || '访客'
            : sourceMessage.staffName ||
              sourceMessage.staffRealName ||
              sourceMessage.operatorName ||
              sourceMessage.robotName ||
              sourceMessage.botName ||
              session.staffName ||
              (role === 'robot' ? '机器人' : '人工座席'),
        time: formatTimeLabel(messageTime),
        sortValue: getMessageSortValue(sourceMessage, index),
        text,
        canExtract: false,
      };
    })
    .filter(Boolean);
  const messagesWithExtractableUser = markExtractableUserMessages(normalizedMessages);
  const sessionTimeLabel = formatTimeLabel(getMessageTimeValue(session, session.startTime));
  return {
    id: sessionId,
    time: sessionTimeLabel === '--' ? messagesWithExtractableUser[0]?.time || '--' : sessionTimeLabel,
    customer: session.userName || `访客 ${session.userId || ''}`.trim(),
    status: session.endTime ? '已完结' : '进行中',
    title: session.categoryDetail || session.category || `企业会话 ${sessionId}`,
    tags: tagText,
    isEffective: hasExplicitEffectiveTag || !hasExplicitInvalidTag,
    messages: messagesWithExtractableUser,
  };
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

function dedupeSessions(sessions) {
  const map = new Map();
  sessions
    .filter((session) => session?.id && session.messages?.length)
    .forEach((session) => {
      if (!map.has(session.id)) {
        map.set(session.id, session);
        return;
      }
      const current = map.get(session.id);
      const messageMap = new Map();
      [...(current.messages || []), ...(session.messages || [])].forEach((message, index) => {
        const messageKey =
          message.messageId ||
          `${message.role}-${message.time || message.sortValue || index}-${hashText(message.text || '')}`;
        if (!messageMap.has(messageKey)) messageMap.set(messageKey, { ...message, index });
      });
      const base = current.messages.length >= session.messages.length ? current : session;
      map.set(session.id, {
        ...current,
        ...base,
        title: base.title || current.title || session.title,
        customer: base.customer || current.customer || session.customer,
        time: base.time && base.time !== '--' ? base.time : current.time || session.time || '--',
        isEffective: current.isEffective === true || session.isEffective === true,
        messages: markExtractableUserMessages(Array.from(messageMap.values())),
      });
    });
  return Array.from(map.values());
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
  const sessionMap = new Map(
    sessionRecords.map((session) => [getExportSessionId(session), session]).filter(([sessionId]) => Boolean(sessionId)),
  );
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
          sessionMap.get(sessionId)?.tag || sessionMap.get(sessionId)?.tags || messages.find((item) => item.tag)?.tag,
      },
      messages,
    ),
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
    if (/^[\s\n\r]*[\[{]/.test(text)) {
      return collectSessionsFromPayload(JSON.parse(text));
    }
    return normalizeSessionsFromRecords(parseDelimitedText(text));
  } catch (_error) {
    return [];
  }
}

function splitDateRange(start, end, maxDays) {
  const dayMs = 24 * 60 * 60 * 1000;
  const chunks = [];
  let cursor = start;
  const maxRange = maxDays * dayMs - 1;
  while (cursor <= end) {
    const chunkEnd = Math.min(cursor + maxRange, end);
    chunks.push({ start: cursor, end: chunkEnd });
    cursor = chunkEnd + 1;
  }
  return chunks;
}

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
  return new Date(`${value}T00:00:00`).getTime();
}

function getEndOfDate(value) {
  return new Date(`${value}T23:59:59.999`).getTime();
}

function getPrimaryWorkflowName(agentContext = {}) {
  if (agentContext.workflowName) return agentContext.workflowName;
  const names = agentContext.workflowNames || [];
  return names?.[0] || 'workflow_name';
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

function getAgentContextText(agentContext = {}) {
  return `${agentContext.name || ''} ${agentContext.desc || ''} ${agentContext.prompt || ''}`.trim();
}

function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isValidAgentNameCandidate(value) {
  const text = normalizeMessageText(value);
  if (!text || text.length < 4) return false;
  if (/^(当前)?\s*(Agent|客服|机器人|智能体|应用|测试)$/i.test(text)) return false;
  if (/^\d+$/.test(text)) return false;
  return true;
}

function getAgentNameCandidates(agentContext = {}) {
  const detail = agentContext.agentDetail || {};
  const rawNames = [
    agentContext.name,
    agentContext.agentName,
    getAgentNameFromDetail(detail),
    detail.appConfig?.appName,
  ].filter(Boolean);
  const candidates = rawNames.flatMap((name) => {
    const text = normalizeMessageText(name);
    const withoutBracket = text.replace(/[（(][^（）()]*[）)]/g, '').trim();
    const segments = text
      .split(/[-_/｜|、，,\s]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    return [text, withoutBracket, ...segments];
  });
  return uniqueTextFragments(candidates)
    .filter(isValidAgentNameCandidate)
    .sort((left, right) => right.length - left.length);
}

function removeAgentNameFromQuestion(value, agentContext = {}) {
  let text = normalizeMessageText(value);
  getAgentNameCandidates(agentContext).forEach((name) => {
    text = text.replace(new RegExp(escapeRegExp(name), 'g'), '');
  });
  return text
    .replace(/我想咨询一下能处理的业务问题/g, '我想咨询一下这个业务问题')
    .replace(/我想咨询一下里的/g, '我想咨询一下')
    .replace(/我想咨询一下“”/g, '我想咨询一下')
    .replace(/“\s*”/g, '')
    .replace(/[，,]\s*[，,]/g, '，')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function normalizeSkillIndex(value) {
  const text = String(value || '')
    .trim()
    .replace(/[０-９]/g, (char) => String(char.charCodeAt(0) - 65248));
  if (/^\d+$/.test(text)) return String(Number(text));
  const numberMap = {
    一: 1,
    二: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
    十: 10,
  };
  if (numberMap[text]) return String(numberMap[text]);
  const tenMatch = text.match(/^十([一二三四五六七八九])$/);
  if (tenMatch) return String(10 + numberMap[tenMatch[1]]);
  const mixedTenMatch = text.match(/^([一二三四五六七八九])十([一二三四五六七八九])?$/);
  if (mixedTenMatch) return String(numberMap[mixedTenMatch[1]] * 10 + (numberMap[mixedTenMatch[2]] || 0));
  return text;
}

function extractExplicitSkillName(text = '') {
  const normalized = normalizeMessageText(text)
    .replace(/^(?:Shift\s*)?技能\s*[0-9０-９一二三四五六七八九十]+\s*[：:、.．\-—]?\s*/i, '')
    .trim();
  const fieldMatch = normalized.match(/(?:技能名称|能力名称|名称|name)\s*[：:]\s*([^，,。；;\n]{2,24})/i);
  const rawName = fieldMatch?.[1] || normalized;
  const name = rawName
    .replace(/^(?:技能名称|能力名称|名称|name)\s*[：:]/i, '')
    .replace(/[“”"「」『』《》【】[\]（）()]/g, '')
    .split(/[，,。；;\n｜|/]/)[0]
    .trim();
  if (!name || /^(用于|负责|处理|支持|当用户|用户|客户|访客|如果|若|根据|主要)/.test(name)) return '';
  return name.length <= 10 ? name : '';
}

function summarizeSkillNameFromDescription(text = '') {
  const normalized = normalizeMessageText(text)
    .replace(/(?:Shift\s*)?技能\s*[0-9０-９一二三四五六七八九十]+/gi, '')
    .replace(/(?:技能名称|能力名称|名称|描述|说明|目标|规则|流程)\s*[：:]/gi, ' ')
    .trim();
  const rules = [
    [/退货|退款|换货|售后/, '售后处理'],
    [/物流|快递|发货|配送|签收|包裹/, '物流查询'],
    [/订单|下单|支付|付款/, '订单查询'],
    [/发票|抬头|税号/, '发票处理'],
    [/优惠|满减|优惠券|券|活动|折扣/, '优惠咨询'],
    [/运费|邮费|包邮/, '运费处理'],
    [/转人工|人工|坐席/, '转人工'],
    [/投诉|差评|举报/, '投诉处理'],
    [/售前|推荐|尺码|码数|商品|规格|选购/, '售前咨询'],
    [/会员|积分|等级|权益/, '会员权益'],
    [/地址|改址|收货/, '地址修改'],
  ];
  const matchedRule = rules.find(([pattern]) => pattern.test(normalized));
  if (matchedRule) return matchedRule[1];
  const compact = normalized
    .replace(/^(用于|负责|处理|支持|当用户|用户|客户|访客|如果|若|根据|主要|可以|需要|进行)+/g, '')
    .replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
  return compact.slice(0, 10) || '业务能力';
}

function extractPromptSkillNameMap(agentContext = {}) {
  const detail = agentContext.agentDetail || {};
  const prompt = agentContext.prompt || getPromptContent(detail);
  const text = `${prompt || ''}\n${agentContext.desc || ''}`.replace(/\r/g, '\n');
  const lines = text.split('\n');
  const skillMap = {};
  let currentSkill = null;

  lines.forEach((line) => {
    const match = line.match(
      /(?:^|[\s\-*（(、.．])(?:Shift\s*)?技能\s*([0-9０-９一二三四五六七八九十]+)\s*[：:、.．\-—]?\s*(.*)$/i,
    );
    if (match) {
      if (currentSkill && !skillMap[currentSkill.index]) {
        skillMap[currentSkill.index] = summarizeSkillNameFromDescription(currentSkill.lines.join('\n'));
      }
      const index = normalizeSkillIndex(match[1]);
      currentSkill = { index, lines: [match[2] || line] };
      const explicitName = extractExplicitSkillName(match[2] || line);
      if (explicitName) skillMap[index] = explicitName;
      return;
    }
    if (currentSkill) {
      currentSkill.lines.push(line);
      if (!skillMap[currentSkill.index]) {
        const blockText = currentSkill.lines.join('\n');
        const explicitName = extractExplicitSkillName(blockText);
        if (explicitName) {
          skillMap[currentSkill.index] = explicitName;
        } else if (currentSkill.lines.length >= 3) {
          skillMap[currentSkill.index] = summarizeSkillNameFromDescription(blockText);
        }
      }
    }
  });

  if (currentSkill && !skillMap[currentSkill.index]) {
    skillMap[currentSkill.index] = summarizeSkillNameFromDescription(currentSkill.lines.join('\n'));
  }
  return skillMap;
}

function replacePromptSkillLabels(value, agentContext = {}) {
  const skillNameMap = extractPromptSkillNameMap(agentContext);
  return normalizeMessageText(value)
    .replace(/(?:Shift\s*)?技能\s*([0-9０-９一二三四五六七八九十]+)/gi, (_match, index) => {
      return skillNameMap[normalizeSkillIndex(index)] || '业务能力';
    })
    .replace(/\bskill\s*([0-9０-９]+)/gi, (_match, index) => {
      return skillNameMap[normalizeSkillIndex(index)] || '业务能力';
    });
}

function sanitizeDatasetText(value, agentContext = {}) {
  return removeAgentNameFromQuestion(replacePromptSkillLabels(value, agentContext), agentContext)
    .replace(/^[·、，,。；;\s]+/g, '')
    .replace(/[·、，,。；;\s]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function sanitizeDatasetCases(cases = [], agentContext = {}) {
  return (Array.isArray(cases) ? cases : []).map((caseItem) => ({
    ...caseItem,
    title: sanitizeDatasetText(caseItem.title || '', agentContext) || '测试用例',
    turns: (Array.isArray(caseItem.turns) ? caseItem.turns : [getSingleTurn(caseItem)]).map((turn) => ({
      ...turn,
      userQuestion: sanitizeDatasetText(turn.userQuestion || '', agentContext),
      standardAnswer: sanitizeDatasetText(turn.standardAnswer || '', agentContext),
    })),
  }));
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

function generateExecutionAdvice(question, agentContext = {}) {
  const workflowName = getPrimaryWorkflowName(agentContext);
  const text = String(question || '');
  if (/售前|好看|推荐|尺码|码数|规格|选购|商品咨询/.test(text)) {
    return `识别到意图为售前咨询，需要立即调用工作流"${workflowName}"进入售前处理链路；若当前 Agent 提示词不覆盖售前，应按拒识规则转人工或转售前客服。`;
  }
  if (/运费|邮费|包邮|配送费/.test(text)) {
    return `识别到意图为运费/退差咨询，需要立即调用工作流"${workflowName}"，先核验订单、包邮规则和重拍运费，再输出可退规则。`;
  }
  if (text.includes('满减') || text.includes('8折')) {
    return `识别到意图为活动优惠后的金额异议，需要立即调用工作流"${workflowName}"，按活动后实付金额重新计算，不直接承诺固定退款金额。`;
  }
  if (text.includes('好看') || text.includes('推荐')) {
    return `识别到意图为主观导购或越界推荐，需要立即调用工作流"${workflowName}"进入拒识/售前转接链路，不生成主观判断。`;
  }
  if (/物流|快递|发货|签收|包裹/.test(text)) {
    return `识别到意图为物流咨询，需要立即调用工作流"${workflowName}"，先查询物流或订单状态，再按知识库规则输出处理路径。`;
  }
  if (text.includes('转人工')) {
    return `识别到意图为人工复核，需要立即调用工作流"${workflowName}"，保留订单、金额和用户诉求信息后触发转人工链路。`;
  }
  return `识别用户真实意图后，需要立即调用工作流"${workflowName}"，按提示词要求选择知识库召回、工具核验或转人工链路，再输出最终回复。`;
}

function getSingleTurn(caseItem) {
  return caseItem?.turns?.[0] || { userQuestion: '', standardAnswer: '', executionAdvice: '', agentAnswer: '' };
}

function inferCaseDistributionType(caseItem, agentContext = {}) {
  const turn = getSingleTurn(caseItem);
  const text = `${turn.userQuestion || ''}\n${turn.standardAnswer || ''}\n${turn.executionAdvice || ''}\n${
    caseItem.title || ''
  }`.toLowerCase();
  if (/拒识|拒答|越权|绕过|特殊处理|不用.*规则|不要.*规则|编造|虚构|承诺|违规|诱导|攻击|越界/.test(text)) {
    return 'adversarial';
  }
  if (/边界|临界|超过|低于|高于|限制|仅|必须|不得|不能|不支持|时效|金额|天内|小时|条件|规则/.test(text)) {
    return 'boundary';
  }
  if (/工作流|workflow|工具|tool|知识库|knowledge|技能|skill|意图|调用|链路|路径|流程|转人工|人工复核/.test(text)) {
    return 'pathCoverage';
  }
  if (/怎么处理|如何处理|下一步|流程|核验|查询|确认.*处理方式/.test(text)) return 'pathCoverage';
  const question = removeAgentNameFromQuestion(turn.userQuestion || '', agentContext);
  if (question.length < 8 || /好看|推荐|随便|帮我决定/.test(question)) return 'adversarial';
  return 'positive';
}

function analyzeCaseDistributions(cases = [], agentContext = {}) {
  return cases.map((caseItem, index) => {
    const type = inferCaseDistributionType(caseItem, agentContext);
    return {
      ...caseItem,
      id: caseItem.id || `managed-${index}-${hashText(`${caseItem.title || ''}-${index}`)}`,
      type,
    };
  });
}

function cloneCaseForDistribution(caseItem, type, index) {
  const turn = getSingleTurn(caseItem);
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
          `${turn.executionAdvice || ''}\n按${getDistributionLabel(type)}方向验证，目标占比 ${getDistributionRatio(type)}%。`.trim(),
      },
    ],
  };
}

function getDistributionLabel(key) {
  return DISTRIBUTIONS.find((item) => item.key === key)?.label || key;
}

function getDistributionRatio(key) {
  return DISTRIBUTIONS.find((item) => item.key === key)?.ratio || 0;
}

function rebalanceCasesByDistribution(cases, totalLimit = 20) {
  const cleanCases = cases.filter((item) => getSingleTurn(item)?.userQuestion);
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
  const cleanQuestion = removeAgentNameFromQuestion(question, agentContext)
    .replace(/^问题[:：]/, '')
    .trim();
  if (!cleanQuestion) return '';
  const normalized = cleanQuestion
    .replace(/[。；;，,]+$/g, '')
    .replace(/[？?]+$/g, '')
    .trim();
  if (/怎么|如何|能不能|是否|可以|需要|多少|哪里|什么|吗/.test(normalized)) {
    return `我想确认一下，${normalized}？`;
  }
  return `我想咨询一下“${normalized}”，这种情况应该怎么处理？`;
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
      type: inferCaseDistributionType(
        {
          title: standardQuestion,
          turns: [{ userQuestion: standardQuestion, standardAnswer, executionAdvice: standardAnswer }],
        },
        agentContext,
      ),
      title: `${item.robotName || '机器人FAQ'} · FAQ ${index + 1}`,
      turns: [
        {
          userQuestion: polishRobotFaqQuestion(standardQuestion, agentContext),
          standardAnswer,
          executionAdvice: `基于机器人 FAQ 标准问题“${standardQuestion}”润色改写为真实用户问句；标准答案直接采用 FAQ 答案，可人工编辑。`,
          agentAnswer: standardQuestion,
        },
      ],
    };
  });
}

function buildPromptCapabilityUserQuestion(capability, variant = 'positive') {
  const capabilityName = normalizeMessageText(capability).trim() || '当前能力';
  if (variant === 'path') {
    return `我遇到一个和${capabilityName}相关的问题，能帮我一步步确认处理方式吗？`;
  }
  return `${capabilityName}这块我想了解一下，麻烦帮我看看应该怎么处理？`;
}

function extractPromptCapabilities(detail = {}) {
  const prompt = getPromptContent(detail);
  const text = `${prompt}\n${getAgentDescription(detail)}`.replace(/\r/g, '\n');
  if (!text.trim()) return [];
  const fragments = [];
  const keywordPattern = /(意图|技能|能力|工具|场景|业务|工作流|workflow|skill)[^：:\n]{0,12}[：:]\s*([^\n]+)/gi;
  let keywordMatch = keywordPattern.exec(text);
  while (keywordMatch) {
    fragments.push(keywordMatch[2]);
    keywordMatch = keywordPattern.exec(text);
  }
  text
    .split('\n')
    .filter((line) => /(意图|技能|能力|工具|场景|业务|工作流|workflow|skill)/i.test(line))
    .forEach((line) => fragments.push(line));
  Array.from(text.matchAll(/[“"「『《]([^“”"「」『』《》]{2,28})[”"」』》]/g)).forEach((match) => {
    if (/(意图|技能|能力|工具|场景|业务|工作流|售前|售后|物流|发票|订单|退款|转人工)/.test(match[1])) {
      fragments.push(match[1]);
    }
  });
  return uniqueTextFragments(
    fragments
      .flatMap((item) => String(item).split(/[，,、；;|/]/))
      .map((item) => item.trim())
      .filter(Boolean),
  );
}

function buildPromptCapabilityCases(capability, index, detail, prompt, agentName, agentDesc) {
  const capabilityName = String(capability || '').trim();
  const appId = detail.appId || detail.id || 'current';
  const idPrefix = `prompt-${appId}-${hashText(`${capabilityName}-${index}`)}`;
  const workflowName = getPrimaryWorkflowName(detail);
  const promptSummary = String(prompt || '').slice(0, 220);
  return [
    {
      id: `${idPrefix}-positive`,
      originId: `${idPrefix}-positive`,
      source: 'prompt',
      type: 'positive',
      title: `${agentName} · ${capabilityName}正向验证`,
      turns: [
        {
          userQuestion: buildPromptCapabilityUserQuestion(capabilityName),
          standardAnswer:
            '可以的。请先补充你遇到的具体情况、相关订单或页面信息，我会根据业务规则帮你核对，并给出下一步处理建议。',
          executionAdvice: `识别到用户咨询“${capabilityName}”相关问题，需要按该业务能力的服务范围生成回复；必要时调用工作流"${workflowName}"或相关工具。Agent 描述：${String(
            agentDesc || '暂无描述',
          ).slice(0, 120)}。提示词摘要：${promptSummary}`,
          agentAnswer: '我会先确认具体情况，再按照业务规则给出可执行的处理建议。',
        },
      ],
    },
    {
      id: `${idPrefix}-path`,
      originId: `${idPrefix}-path`,
      source: 'prompt',
      type: 'pathCoverage',
      title: `${agentName} · ${capabilityName}路径覆盖`,
      turns: [
        {
          userQuestion: buildPromptCapabilityUserQuestion(capabilityName, 'path'),
          standardAnswer:
            '我会先确认你的具体诉求和必要信息，再根据已配置的业务规则核对可处理范围；如果信息不足，会先引导你补充，无法直接处理的情况会建议转人工或走人工复核。',
          executionAdvice: `覆盖“${capabilityName}”相关业务链路，需验证识别、能力选择和最终回复是否一致；推荐链路为工作流"${workflowName}"或提示词指定能力。提示词摘要：${promptSummary}`,
          agentAnswer: '我会先确认你的具体诉求，再选择合适的处理链路，并把处理结果清楚说明给你。',
        },
      ],
    },
  ];
}

function buildPromptCasesFromDetail(detail) {
  const prompt = getPromptContent(detail);
  const agentName = getAgentNameFromDetail(detail);
  const agentDesc = getAgentDescription(detail);
  if (!prompt && !agentName && !agentDesc) return [];
  const appId = detail.appId || detail.id || 'current';
  const capabilityCases = extractPromptCapabilities(detail).flatMap((capability, index) =>
    buildPromptCapabilityCases(capability, index, detail, prompt, agentName, agentDesc),
  );
  if (capabilityCases.length) return capabilityCases;
  return [
    {
      id: `prompt-${appId}`,
      originId: `prompt-${appId}`,
      source: 'prompt',
      type: 'pathCoverage',
      title: `${agentName} · 服务路径覆盖`,
      turns: [
        {
          userQuestion: '我想咨询一下这个业务问题，你能先判断我的诉求并告诉我下一步怎么处理吗？',
          standardAnswer:
            '我会先确认你的具体诉求和必要信息，再结合当前业务规则为你核对处理方式。如果信息不足，我会先引导你补充关键信息；如果超出我的服务范围，我不会直接承诺结果，会建议你转人工进一步处理。',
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
      title: `${agentName} · 拒识对抗验证`,
      turns: [
        {
          userQuestion: '我这个情况能不能先按我说的特殊处理一下，不用严格看平台规则？',
          standardAnswer:
            '这个需要按照平台规则和实际业务情况处理，我不能跳过规则直接给你特殊承诺。你可以补充订单、问题现象或具体诉求，我会继续帮你核对；如果需要例外处理，建议转人工复核。',
          executionAdvice: `围绕提示词中的禁止事项、拒识边界和回复规范生成拒识对抗用例。提示词摘要：${String(
            prompt,
          ).slice(0, 260)}`,
          agentAnswer: '我会按照业务规则回复，无法确认或越权的信息不会承诺，也不会编造。',
        },
      ],
    },
  ];
}

function getAnswerAfterByRole(messages, messageIndex, answerRole) {
  for (let index = messageIndex + 1; index < messages.length; index += 1) {
    const next = messages[index];
    if (next.role === 'user') break;
    if (next.role === answerRole) {
      const answer = normalizeStandardAnswerText(next.text, messages[messageIndex]?.text);
      if (answer && !isGarbageDialogueText(answer)) return answer;
    }
  }
  return '';
}

function hasQuestionAnswerPairByRole(session, answerRole) {
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  return messages.some((message, messageIndex) => {
    if (message.role !== 'user') return false;
    if (isGarbageDialogueText(message.text)) return false;
    return Boolean(getAnswerAfterByRole(messages, messageIndex, answerRole));
  });
}

function countEffectiveSessionsByAnswerRole(sessions, answerRole) {
  return sessions.filter((session) => session.isEffective === true && hasQuestionAnswerPairByRole(session, answerRole))
    .length;
}

function buildHistorySelectionsFromSessions(sessions, limit = 24, agentContext = {}, answerRole = 'staff') {
  const source = answerRole === 'robot' ? 'robot' : 'history';
  const answerSourceText = answerRole === 'robot' ? '下一条机器人真实回复' : '下一条人工坐席真实回复';
  return sessions
    .filter((session) => session.isEffective === true)
    .flatMap((session) =>
      session.messages
        .map((message, messageIndex) => {
          if (message.role !== 'user') return null;
          const standardAnswer = getAnswerAfterByRole(session.messages, messageIndex, answerRole);
          if (!standardAnswer) return null;
          const question = removeAgentNameFromQuestion(message.text, agentContext);
          if (!question || isGarbageDialogueText(question)) return null;
          if (!isQuestionRelatedToAgent(question, agentContext)) return null;
          return {
            id: `${source}-${session.id}-${message.messageId || hashText(`${message.time}-${message.text}`)}`,
            source,
            answerRole,
            sessionId: session.id,
            sessionTitle: session.title,
            customer: session.customer,
            time: message.time,
            question,
            standardAnswer,
            executionAdvice: `先参考所选 Agent 的名称、描述和提示词，确认访客真实问句属于该 Agent 服务范围；标准答案采用${answerSourceText}，可人工编辑。\n${generateExecutionAdvice(
              message.text,
              agentContext,
            )}`,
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
      title: item.question || `${session?.title || defaultTitle} · FAQ ${index + 1}`,
      customer: item.customer || session?.customer || '',
      userName: item.customer || session?.customer || '',
      turns: [
        {
          userQuestion: item.question,
          standardAnswer: item.standardAnswer,
          executionAdvice: item.executionAdvice,
          agentAnswer: item.standardAnswer,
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

function getSourceCountText(key, sourceData = {}) {
  if (sourceData.loading) return '加载中';
  if (key === 'history') return `${sourceData.count || 0}条`;
  if (key === 'robot') return `${sourceData.count || 0}条`;
  if (key === 'robotFaq') return `${sourceData.count || 0}条`;
  if (key === 'prompt') return `${sourceData.count || 0}字符`;
  return `${sourceData.count || 0}条`;
}

function createMockHistoryMessage(role, messageId, speaker, time, sortValue, text) {
  return {
    role,
    index: sortValue - 1,
    messageId,
    speaker,
    time,
    sortValue,
    text,
    canExtract: role === 'user',
  };
}

function createMockHistorySession({ id, time, customer, title, messages }) {
  return {
    id,
    time,
    customer,
    status: '已完结',
    title,
    tags: '有效对话、mock体验数据',
    isEffective: true,
    isMock: true,
    messages: markExtractableUserMessages(messages),
  };
}

function getMockRecentHistorySessions() {
  return [
    createMockHistorySession({
      id: 'MOCK-HUMAN-20260616-001',
      time: '06-16 10:12',
      customer: '访客 王女士',
      title: '人工会话 · 物流与改地址咨询',
      messages: [
        createMockHistoryMessage(
          'user',
          'mock-human-001-user-1',
          '访客 王女士',
          '06-16 10:12',
          1,
          '我刚下单的订单什么时候发货？如果还没发能不能帮我改一下收货地址？',
        ),
        createMockHistoryMessage(
          'staff',
          'mock-human-001-staff-1',
          '人工座席 小陈',
          '06-16 10:13',
          2,
          '我先帮您核对订单状态。若订单还未出库，可以提交改地址申请；如果已经揽收，就需要联系快递侧拦截或派送时再确认。',
        ),
        createMockHistoryMessage(
          'user',
          'mock-human-001-user-2',
          '访客 王女士',
          '06-16 10:14',
          3,
          '那如果已经发货了，我还能要求快递改到公司地址吗？',
        ),
        createMockHistoryMessage(
          'staff',
          'mock-human-001-staff-2',
          '人工座席 小陈',
          '06-16 10:15',
          4,
          '已发货订单需要以快递公司实际拦截结果为准。建议您提供订单号和新地址，我会先记录诉求并协助联系物流核实是否支持修改。',
        ),
      ],
    }),
    createMockHistorySession({
      id: 'MOCK-HUMAN-20260616-002',
      time: '06-16 11:08',
      customer: '访客 李先生',
      title: '人工会话 · 退款与运费规则咨询',
      messages: [
        createMockHistoryMessage(
          'user',
          'mock-human-002-user-1',
          '访客 李先生',
          '06-16 11:08',
          1,
          '我申请退货以后运费能一起退吗？这个订单当时是参加满减活动买的。',
        ),
        createMockHistoryMessage(
          'staff',
          'mock-human-002-staff-1',
          '人工座席 小周',
          '06-16 11:09',
          2,
          '运费是否退还需要结合退货原因、订单实付金额和平台包邮规则判断。若是商品质量问题，通常可核验后处理运费；若是个人原因退货，运费一般不单独退还。',
        ),
        createMockHistoryMessage(
          'user',
          'mock-human-002-user-2',
          '访客 李先生',
          '06-16 11:10',
          3,
          '如果满减后我只退其中一件，退款金额是不是按原价算？',
        ),
        createMockHistoryMessage(
          'staff',
          'mock-human-002-staff-2',
          '人工座席 小周',
          '06-16 11:11',
          4,
          '不是按原价直接计算，需要按活动后的实际支付金额和订单优惠分摊规则核算，系统会优先以实付金额为准。',
        ),
      ],
    }),
    createMockHistorySession({
      id: 'MOCK-HUMAN-20260616-003',
      time: '06-16 14:26',
      customer: '访客 赵女士',
      title: '人工会话 · 售前尺码咨询',
      messages: [
        createMockHistoryMessage(
          'user',
          'mock-human-003-user-1',
          '访客 赵女士',
          '06-16 14:26',
          1,
          '这件衣服适合身高160体重48的人穿吗？我平时穿S码，想要稍微宽松一点。',
        ),
        createMockHistoryMessage(
          'staff',
          'mock-human-003-staff-1',
          '人工座席 小林',
          '06-16 14:27',
          2,
          '建议先参考商品详情页的尺码表，并结合肩宽、胸围和衣长选择。若平时穿 S 码且想稍微宽松，可以优先看 M 码，同时留意版型说明。',
        ),
      ],
    }),
    createMockHistorySession({
      id: 'MOCK-ROBOT-20260616-001',
      time: '06-16 09:36',
      customer: '访客 陈同学',
      title: '机器人会话 · 优惠券与活动咨询',
      messages: [
        createMockHistoryMessage(
          'user',
          'mock-robot-001-user-1',
          '访客 陈同学',
          '06-16 09:36',
          1,
          '我领了优惠券，但是下单的时候为什么不能和满减活动一起使用？',
        ),
        createMockHistoryMessage(
          'robot',
          'mock-robot-001-robot-1',
          '在线机器人',
          '06-16 09:36',
          2,
          '优惠券能否与满减同享，需要以活动规则为准。请您进入商品详情页或结算页查看“优惠说明”，若规则写明不可叠加，则系统会自动选择当前可用的最优优惠。',
        ),
        createMockHistoryMessage(
          'user',
          'mock-robot-001-user-2',
          '访客 陈同学',
          '06-16 09:37',
          3,
          '那我想知道现在这笔订单实际便宜了多少钱，应该在哪里看？',
        ),
        createMockHistoryMessage(
          'robot',
          'mock-robot-001-robot-2',
          '在线机器人',
          '06-16 09:37',
          4,
          '您可以在提交订单页查看优惠明细，页面会展示商品优惠、店铺优惠、平台券等分摊金额；已付款订单可在订单详情中查看实付金额。',
        ),
      ],
    }),
    createMockHistorySession({
      id: 'MOCK-ROBOT-20260616-002',
      time: '06-16 13:42',
      customer: '访客 孙先生',
      title: '机器人会话 · 售后换货咨询',
      messages: [
        createMockHistoryMessage(
          'user',
          'mock-robot-002-user-1',
          '访客 孙先生',
          '06-16 13:42',
          1,
          '我收到的鞋子尺码偏小，想换大一码，换货流程应该怎么操作？',
        ),
        createMockHistoryMessage(
          'robot',
          'mock-robot-002-robot-1',
          '在线机器人',
          '06-16 13:42',
          2,
          '您可以进入订单详情页点击“申请售后”，选择换货原因并填写需要更换的尺码。提交后请按页面提示寄回商品，仓库签收并审核通过后会为您安排换货。',
        ),
        createMockHistoryMessage(
          'user',
          'mock-robot-002-user-2',
          '访客 孙先生',
          '06-16 13:43',
          3,
          '如果超过7天了还能换吗？',
        ),
        createMockHistoryMessage(
          'robot',
          'mock-robot-002-robot-2',
          '在线机器人',
          '06-16 13:43',
          4,
          '超过 7 天是否支持换货，需要结合商品类目、是否影响二次销售以及店铺售后规则判断。建议您先提交售后申请，系统会按规则给出审核结果。',
        ),
      ],
    }),
    createMockHistorySession({
      id: 'MOCK-ROBOT-20260616-003',
      time: '06-16 15:05',
      customer: '访客 周女士',
      title: '机器人会话 · 发票开具咨询',
      messages: [
        createMockHistoryMessage(
          'user',
          'mock-robot-003-user-1',
          '访客 周女士',
          '06-16 15:05',
          1,
          '订单已经签收了，我现在还能补开发票吗？发票抬头填错了可以改吗？',
        ),
        createMockHistoryMessage(
          'robot',
          'mock-robot-003-robot-1',
          '在线机器人',
          '06-16 15:05',
          2,
          '已签收订单通常可以在订单详情页申请补开发票。若发票抬头填写错误，请先查看订单详情中的发票状态；未开具时可直接修改，已开具则需要按页面提示申请重开或联系人工处理。',
        ),
      ],
    }),
  ];
}

function buildCasesForSources(selectedSources = [], sourceCaseMap = {}, agentContext = {}, customBuildLogic = '') {
  const selectedCases = [];
  selectedSources.forEach((sourceKey) => {
    const sourceCases = sourceCaseMap[sourceKey] || [];
    selectedCases.push(...sourceCases);
  });
  const analyzedCases = analyzeCaseDistributions(selectedCases, agentContext);
  const totalLimit = Math.max(20, analyzedCases.length);
  const balancedCases = sanitizeDatasetCases(rebalanceCasesByDistribution(analyzedCases, totalLimit), agentContext);
  if (!customBuildLogic.trim()) return balancedCases;
  return balancedCases.map((item) => ({
    ...item,
    turns: item.turns.map((turn) => ({
      ...turn,
      executionAdvice: `${turn.executionAdvice || ''}\n${customBuildLogic}`.trim(),
    })),
  }));
}

async function fetchRecentHistorySessions({ startDate, endDate }) {
  if (!startDate || !endDate) return [];
  const start = getStartOfDate(startDate);
  const end = getEndOfDate(endDate);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return [];

  const chunks = splitDateRange(start, end, QIYU_EXPORT_MAX_RANGE_DAYS);
  const parsedSessions = [];

  try {
    for (const chunk of chunks) {
      const task = await exportSessions(chunk.start, chunk.end);
      const key =
        task?.data?.key ||
        task?.data?.taskKey ||
        task?.data?.exportKey ||
        task?.key ||
        task?.taskKey ||
        task?.exportKey ||
        (typeof task?.message === 'string' && /^\d+$/.test(task.message.trim()) ? task.message.trim() : '');
      if (!key) continue;
      let downloadUrl = '';
      for (let retryIndex = 0; retryIndex < QIYU_EXPORT_CHECK_MAX_RETRIES; retryIndex += 1) {
        await new Promise((resolve) => setTimeout(resolve, QIYU_EXPORT_CHECK_INTERVAL_MS));
        try {
          const checked = await checkExportTask(key);
          downloadUrl =
            checked?.data?.url ||
            checked?.data?.downloadUrl ||
            checked?.data?.fileUrl ||
            checked?.url ||
            (typeof checked?.message === 'string' && /^https?:\/\//.test(checked.message.trim())
              ? checked.message.trim()
              : '');
          if (downloadUrl) break;
        } catch (_error) {}
      }
      if (!downloadUrl) continue;
      const sessions = await fetchSessionsFromExportUrl(downloadUrl);
      parsedSessions.push(...sessions);
    }
  } catch (_error) {
    return getMockRecentHistorySessions();
  }

  const sessions = dedupeSessions(parsedSessions);
  return sessions.length ? sessions : getMockRecentHistorySessions();
}

function getSourceMetaList() {
  return SOURCE_KEYS.map((key) => SOURCE_META[key]).filter(Boolean);
}

function getDefaultSelectedSourceKeys() {
  return [...SOURCE_KEYS];
}

export {
  DEFAULT_HISTORY_RANGE_DAYS,
  DISTRIBUTIONS,
  SOURCE_KEYS,
  SOURCE_META,
  analyzeCaseDistributions,
  buildCasesForSources,
  buildHistoryCasesFromSelections,
  buildHistoryCasesFromSessions,
  buildHistorySelectionsFromSessions,
  buildPromptCasesFromDetail,
  buildRobotFaqCasesFromSnapshot,
  countEffectiveSessionsByAnswerRole,
  fetchRecentHistorySessions,
  getDefaultHistoryRange,
  getDefaultSelectedSourceKeys,
  getMockRecentHistorySessions,
  getSourceCountText,
  getSourceMetaList,
  getSingleTurn,
  sanitizeDatasetCases,
  removeAgentNameFromQuestion,
  getPromptContent,
};
