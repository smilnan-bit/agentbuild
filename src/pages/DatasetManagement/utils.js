const DISTRIBUTION_LABELS = {
  positive: '正向验证',
  adversarial: '拒识对抗',
  boundary: '边界测试',
  pathCoverage: '路径覆盖',
};

const SOURCE_LABELS = {
  history: '人工会话',
  robot: '机器人会话',
  robotFaq: '机器人 FAQ',
  manual: '手工添加',
  excel: '导入 Excel',
  historySupplement: '从历史对话抽取',
  prompt: 'Agent 提示词',
};

const CREATION_METHOD_LABELS = {
  rebuild: '重新搭建测试集',
  manual: '手工添加',
  excel: '导入 Excel',
  auto_testing: 'Agent 自动测评',
};

const DATASET_SOURCE_OPTIONS = [
  {
    key: 'rebuild',
    label: '重新搭建测试集',
    desc: '从人工会话、机器人会话、机器人 FAQ 和 Agent 提示词中重新搭建测试集。',
  },
  {
    key: 'excel',
    label: '导入 Excel',
    desc: '解析表格中的用户问题和标准答案，批量生成测试集。',
  },
  {
    key: 'manual',
    label: '手工添加',
    desc: '逐条填写用户问题和标准答案，适合补充专项验证用例。',
  },
];

function createId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
}

function getNowLabel() {
  const date = new Date();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `${month}-${day} ${hour}:${minute}`;
}

function createDraftRow(question = '', answer = '') {
  return {
    id: createId('draft-case'),
    userQuestion: question,
    standardAnswer: answer,
    type: 'positive',
  };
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

function getExcelQuestion(row) {
  return String(
    getRecordValue(row, [
      '用户问题',
      '客户问题',
      '消费者问题',
      '访客问题',
      '问题',
      '提问',
      'question',
      'userQuestion',
      'customerQuestion',
    ]) || '',
  ).trim();
}

function getExcelAnswer(row) {
  return String(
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
    ]) || '',
  ).trim();
}

function parseExcelPairs(workbook) {
  const sheetName = workbook.SheetNames[0];
  const worksheet = workbook.Sheets[sheetName];
  if (!worksheet) return [];
  return XLSX.utils
    .sheet_to_json(worksheet, { defval: '', raw: false })
    .map((row, index) => ({
      id: createId(`excel-${sheetName}-${index + 1}`),
      userQuestion: getExcelQuestion(row),
      standardAnswer: getExcelAnswer(row),
    }))
    .filter((item) => item.userQuestion && item.standardAnswer);
}

function getDistributionSummary(cases = []) {
  const countMap = cases.reduce((acc, item) => {
    acc[item.type] = (acc[item.type] || 0) + 1;
    return acc;
  }, {});
  return Object.entries(DISTRIBUTION_LABELS)
    .map(([key, label]) => ({ key, label, count: countMap[key] || 0 }))
    .filter((item) => item.count > 0);
}

function getSourceSummary(cases = []) {
  const countMap = cases.reduce((acc, item) => {
    acc[item.source] = (acc[item.source] || 0) + 1;
    return acc;
  }, {});
  return Object.entries(SOURCE_LABELS)
    .map(([key, label]) => ({ key, label, count: countMap[key] || 0 }))
    .filter((item) => item.count > 0);
}

function getCreationMethod(dataset) {
  if (dataset?.sourceType) return dataset.sourceType;
  if (dataset?.appId || dataset?.agentName) return 'auto_testing';
  return 'manual';
}

function getCreationMethodLabel(dataset) {
  return CREATION_METHOD_LABELS[getCreationMethod(dataset)] || '手工添加';
}

function getAssociatedAgent(dataset) {
  return getCreationMethod(dataset) === 'auto_testing' ? dataset?.agentName || '未选择 Agent' : '无';
}

function getSingleTurn(caseItem) {
  return caseItem?.turns?.[0] || {};
}

function buildCasesFromPairs(pairs, source) {
  return pairs.map((item, index) => ({
    id: item.id || createId(`${source}-case`),
    originId: item.id || createId(`${source}-origin`),
    source,
    type: item.type || 'positive',
    title:
      source === 'history'
        ? `${item.sessionTitle || '历史会话'} · FAQ ${index + 1}`
        : `${SOURCE_LABELS[source] || source} · FAQ ${index + 1}`,
    turns: [
      {
        userQuestion: item.userQuestion || item.question,
        standardAnswer: item.standardAnswer,
        executionAdvice: '',
        agentAnswer: '',
      },
    ],
  }));
}

export {
  DATASET_SOURCE_OPTIONS,
  DISTRIBUTION_LABELS,
  SOURCE_LABELS,
  CREATION_METHOD_LABELS,
  buildCasesFromPairs,
  createDraftRow,
  createId,
  getAssociatedAgent,
  getCreationMethod,
  getCreationMethodLabel,
  getDistributionSummary,
  getExcelAnswer,
  getExcelQuestion,
  getNowLabel,
  getRecordValue,
  getSingleTurn,
  getSourceSummary,
  normalizeRecordKey,
  parseExcelPairs,
};
import * as XLSX from 'xlsx';
