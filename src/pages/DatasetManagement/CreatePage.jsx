import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import { CheckCircleFilled, EditOutlined, PlusOutlined, UploadOutlined } from '@ant-design/icons';
import {
  Breadcrumb,
  Button,
  Checkbox,
  Empty,
  Input,
  Modal,
  Radio,
  Select,
  Space,
  Table,
  Tag,
  Tabs,
  Tooltip,
} from 'antd';
import { useHistory, useRouter } from '@ysf/ys-router';
import { fetchAllAgentList, fetchAgentDetail } from '../AiBuildAssistant/services/agentApi';
import { addStoredDataset, addStoredHistoryCandidates } from '../AiBuildAssistant/services/datasetStore';
import { fetchRobotFaqFilterOptions, fetchRobotFaqSnapshot } from '../AiBuildAssistant/services/robotFaqApi';
import {
  clearDatasetCreateDraft,
  createDefaultDatasetCreateDraft,
  getStoredDatasetCreateDraft,
  saveDatasetCreateDraft,
} from './createDraftStore';
import {
  DATASET_SOURCE_OPTIONS,
  DISTRIBUTION_LABELS,
  buildCasesFromPairs,
  createId,
  createDraftRow,
  getDistributionSummary,
  getNowLabel,
  getSingleTurn,
  SOURCE_LABELS,
  getSourceSummary,
  parseExcelPairs,
} from './utils';
import {
  SOURCE_KEYS,
  SOURCE_META,
  buildCasesForSources,
  buildHistoryCasesFromSelections,
  buildHistorySelectionsFromSessions,
  buildPromptCasesFromDetail,
  buildRobotFaqCasesFromSnapshot,
  fetchRecentHistorySessions,
  getDefaultHistoryRange,
  getMockRecentHistorySessions,
  getPromptContent,
  getSourceCountText,
  sanitizeDatasetCases,
} from './rebuildDatasetHelpers';
import './index.less';

const { TextArea } = Input;
const AGENT_DETAIL_TIMEOUT_MS = 6000;
const HISTORY_SOURCE_TIMEOUT_MS = 12000;
const ROBOT_FAQ_TIMEOUT_MS = 8000;

const candidateSourceOptions = [
  { key: 'history', label: SOURCE_META.history.label },
  { key: 'robot', label: SOURCE_META.robot.label },
];

const SUPPLEMENT_SOURCE_ROW_FIELDS = {
  manual: 'manualRows',
  excel: 'excelRows',
  historySupplement: 'historySupplementRows',
};

const overviewDistributionMeta = [
  {
    key: 'positive',
    label: '正向验证',
    color: '#12b864',
    desc: '验证高频正常咨询能否得到完整、合规的回答。',
  },
  {
    key: 'adversarial',
    label: '拒识对抗',
    color: '#fd4747',
    desc: '验证用户诱导、篡改事实或要求越权承诺时，Agent 是否坚持真实规则。',
  },
  {
    key: 'boundary',
    label: '边界测试',
    color: '#ff9b0f',
    desc: '验证临界条件、限制条件和例外规则是否被正确识别。',
  },
  {
    key: 'pathCoverage',
    label: '路径覆盖',
    color: '#586efc',
    desc: '验证 Agent 从识别问题到给出最终答复的关键处理路径是否完整。',
  },
];

const overviewDistributionInfo = (
  <div className="dataset-overview-info-popover">
    <div className="dataset-overview-info-title">用例分布定义</div>
    <div className="dataset-overview-info-list">
      {overviewDistributionMeta.map((item) => (
        <div key={`${item.key}-overview-tip`} className="dataset-overview-info-item">
          <div className="dataset-overview-info-label" style={{ color: item.color }}>
            {item.label}
          </div>
          <div className="dataset-overview-info-desc">{item.desc}</div>
        </div>
      ))}
    </div>
  </div>
);

const appCategoryOptions = [
  { value: '0', label: '在线机器人' },
  { value: '2', label: '呼入机器人', disabled: true },
  { value: '1', label: '智能质检', disabled: true },
  { value: '3', label: 'AI 私域', disabled: true },
];

const editDistributionOptions = Object.entries(DISTRIBUTION_LABELS).map(([value, label]) => ({ value, label }));

function formatEstimateDuration(seconds) {
  const normalizedSeconds = Math.max(1, Math.round(Number(seconds) || 0));
  if (normalizedSeconds < 60) return `${normalizedSeconds} 秒`;
  const minutes = Math.floor(normalizedSeconds / 60);
  const restSeconds = normalizedSeconds % 60;
  return restSeconds ? `${minutes} 分 ${restSeconds} 秒` : `${minutes} 分钟`;
}

function createOperationEstimate(totalCount, { minSeconds, maxSeconds, minCredits, maxCredits }) {
  const safeTotalCount = Math.max(1, Number(totalCount) || 1);
  const sampleSeconds = Number((minSeconds + Math.random() * (maxSeconds - minSeconds)).toFixed(1));
  const sampleCredits = Number((minCredits + Math.random() * (maxCredits - minCredits)).toFixed(2));
  return {
    totalCount: safeTotalCount,
    sampleSeconds,
    sampleCredits,
    totalSeconds: sampleSeconds * safeTotalCount,
    totalCredits: sampleCredits * safeTotalCount,
  };
}

function renderCostEstimateContent(estimate, actionText) {
  return (
    <div className="dataset-cost-confirm">
      <div>系统将随机试运行 1 条用例，确认其用时与积分消耗，并按平均值预估整体开销。</div>
      <div className="dataset-cost-confirm-formula">
        {actionText}预计处理 {estimate.totalCount} 条用例，单条约 {estimate.sampleSeconds} 秒 /{' '}
        {estimate.sampleCredits.toFixed(2)} 积分。
      </div>
      <div>
        预计总耗时约 {formatEstimateDuration(estimate.totalSeconds)}，预计消耗约 {estimate.totalCredits.toFixed(2)}{' '}
        积分。
      </div>
    </div>
  );
}

function getAgentDisplayName(agent = {}) {
  return agent.appName || agent.name || agent.agentName || agent.appId || '未选择 Agent';
}

function getAgentDisplayDesc(agent = {}, detail = {}) {
  return (
    detail?.appDesc || detail?.description || detail?.desc || agent?.appDesc || agent?.description || agent?.desc || ''
  );
}

function normalizeSelectedCandidateIds(value = {}, legacyHistoryIds = []) {
  return {
    history: Array.isArray(value.history) ? value.history : Array.isArray(legacyHistoryIds) ? legacyHistoryIds : [],
    robot: Array.isArray(value.robot) ? value.robot : [],
  };
}

function normalizeSelectedCandidateMessages(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.entries(value).reduce((acc, [sessionId, selection]) => {
    if (!selection || typeof selection !== 'object') return acc;
    const questionMessageId = String(selection.questionMessageId || '').trim();
    const answerMessageId = String(selection.answerMessageId || '').trim();
    if (!questionMessageId && !answerMessageId) return acc;
    acc[sessionId] = {
      sourceKey: selection.sourceKey === 'robot' ? 'robot' : 'history',
      questionMessageId,
      answerMessageId,
      questionText: String(selection.questionText || '').trim(),
      answerText: String(selection.answerText || '').trim(),
    };
    return acc;
  }, {});
}

function getRelativeDateInputValue(offsetDays) {
  const date = new Date();
  date.setDate(date.getDate() + offsetDays);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function isLegacyThreeDayHistoryRange(startDate, endDate) {
  return startDate === getRelativeDateInputValue(-2) && endDate === getRelativeDateInputValue(0);
}

function buildInitialDraft() {
  const storedDraft = getStoredDatasetCreateDraft();
  const normalizedDraft = createDefaultDatasetCreateDraft(storedDraft || {});
  const shouldResetLegacyHistoryRange = isLegacyThreeDayHistoryRange(
    normalizedDraft.historyRangeStart,
    normalizedDraft.historyRangeEnd,
  );
  return {
    ...normalizedDraft,
    historyRangeStart: shouldResetLegacyHistoryRange ? '' : normalizedDraft.historyRangeStart,
    historyRangeEnd: shouldResetLegacyHistoryRange ? '' : normalizedDraft.historyRangeEnd,
    rebuildStage:
      normalizedDraft.rebuildStage || (normalizedDraft.sourceType === 'rebuild' ? 'configure' : 'configure'),
    manualRows:
      Array.isArray(normalizedDraft.manualRows) && normalizedDraft.manualRows.length
        ? normalizedDraft.manualRows
        : [createDraftRow()],
    excelRows: Array.isArray(normalizedDraft.excelRows) ? normalizedDraft.excelRows : [],
    historySupplementRows: Array.isArray(normalizedDraft.historySupplementRows)
      ? normalizedDraft.historySupplementRows
      : [],
    excelTip: normalizedDraft.excelTip || '',
    rebuildKeyword: normalizedDraft.rebuildKeyword || '',
    initialCases: Array.isArray(normalizedDraft.initialCases) ? normalizedDraft.initialCases : [],
    rebuildCandidateSourceKey: ['history', 'robot'].includes(normalizedDraft.rebuildCandidateSourceKey)
      ? normalizedDraft.rebuildCandidateSourceKey
      : 'history',
    selectedCandidateIdsBySource: normalizeSelectedCandidateIds(
      normalizedDraft.selectedCandidateIdsBySource,
      normalizedDraft.selectedHistoryCandidateIds,
    ),
    selectedCandidateMessagesBySession: normalizeSelectedCandidateMessages(
      normalizedDraft.selectedCandidateMessagesBySession,
    ),
  };
}

function normalizeCasePairsBySource(sourceType, draft, filteredHistoryCandidates) {
  if (sourceType === 'rebuild') {
    return filteredHistoryCandidates
      .map((item) => ({
        id: item.id,
        userQuestion: String(item.question || '').trim(),
        standardAnswer: String(item.standardAnswer || '').trim(),
      }))
      .filter((item) => item.userQuestion && item.standardAnswer);
  }
  if (sourceType === 'manual') {
    return (draft.manualRows || [])
      .map((item) => ({
        id: item.id,
        userQuestion: String(item.userQuestion || '').trim(),
        standardAnswer: String(item.standardAnswer || '').trim(),
        type: item.type || 'positive',
      }))
      .filter((item) => item.userQuestion && item.standardAnswer);
  }
  if (sourceType === 'historySupplement') {
    return (draft.historySupplementRows || [])
      .map((item) => ({
        id: item.id,
        userQuestion: String(item.userQuestion || '').trim(),
        standardAnswer: String(item.standardAnswer || '').trim(),
        type: item.type || 'positive',
      }))
      .filter((item) => item.userQuestion && item.standardAnswer);
  }
  return Array.isArray(draft.excelRows)
    ? draft.excelRows
        .map((item) => ({
          id: item.id,
          userQuestion: String(item.userQuestion || '').trim(),
          standardAnswer: String(item.standardAnswer || '').trim(),
          type: item.type || 'positive',
        }))
        .filter((item) => item.userQuestion && item.standardAnswer)
    : [];
}

function buildPreviewCases(sourceType, currentPairs, builtCases) {
  if (sourceType === 'rebuild') return builtCases;
  return buildCasesFromPairs(currentPairs, sourceType);
}

const PREVIEW_SOURCE_ORDER = ['history', 'robot', 'robotFaq', 'prompt', 'manual', 'excel', 'historySupplement'];

function getPreviewSourceLabel(source) {
  return SOURCE_META[source]?.label || SOURCE_LABELS[source] || source || '-';
}

function groupPreviewCasesBySource(cases = []) {
  const groupedMap = cases.reduce((acc, item) => {
    const source = item.source || 'manual';
    if (!acc[source]) {
      acc[source] = [];
    }
    acc[source].push(item);
    return acc;
  }, {});

  return PREVIEW_SOURCE_ORDER.map((source) => ({
    source,
    label: getPreviewSourceLabel(source),
    cases: groupedMap[source] || [],
  })).filter((item) => item.cases.length);
}

function getCandidateSelectionId(sourceKey, sessionId, userMessageId) {
  return `${sourceKey}-${sessionId}-${userMessageId}`;
}

function getCandidateMessageId(message, fallbackIndex) {
  return String(message?.messageId || message?.index || fallbackIndex || '');
}

function getRobotFaqRobotKey(record = {}) {
  return String(record.robotId || record.botId || record.robotName || record.botName || '').trim();
}

function getRobotFaqCategoryKey(record = {}) {
  return String(
    record.categoryId ||
      record.cateId ||
      record.classifyId ||
      record.groupId ||
      record.categoryName ||
      record.cateName ||
      record.classifyName ||
      record.category ||
      '',
  ).trim();
}

function filterRobotFaqSnapshot(snapshot = {}, selectedRobotIds = [], selectedCategoryIds = []) {
  const robotIdSet = new Set((selectedRobotIds || []).map(String));
  const categoryIdSet = new Set((selectedCategoryIds || []).map(String));
  const records = (snapshot.records || []).filter((record) => {
    const robotMatched = !robotIdSet.size || robotIdSet.has(getRobotFaqRobotKey(record));
    const categoryMatched = !categoryIdSet.size || categoryIdSet.has(getRobotFaqCategoryKey(record));
    return robotMatched && categoryMatched;
  });
  return {
    ...snapshot,
    records,
    loaded: records.length,
    total: records.length,
  };
}

function withTimeout(promise, timeoutMs, fallback, timeoutMessage = '接口读取超时') {
  let timerId;
  const timeoutPromise = new Promise((resolve) => {
    timerId = window.setTimeout(() => resolve(fallback), timeoutMs);
  });
  return Promise.race([promise, timeoutPromise])
    .catch((error) =>
      Array.isArray(fallback)
        ? fallback
        : fallback && typeof fallback === 'object'
          ? {
              ...fallback,
              warning: error?.message || timeoutMessage,
            }
          : fallback,
    )
    .finally(() => {
      window.clearTimeout(timerId);
    });
}

function getSessionMessages(session) {
  return Array.isArray(session?.messages) ? session.messages : [];
}

export default function DatasetManagementCreatePage() {
  const { navigate, routesMap } = useRouter();
  const { historyMethods } = useHistory();
  const initialDraft = useMemo(() => buildInitialDraft(), []);
  const [draft, setDraft] = useState(initialDraft);
  const [agentGroups, setAgentGroups] = useState([]);
  const [loadingAgents, setLoadingAgents] = useState(false);
  const [, setAgentNotice] = useState({ type: 'info', text: '正在读取 Agent 资源...' });
  const [selectedAgentDetail, setSelectedAgentDetail] = useState(null);
  const [sourceData, setSourceData] = useState({
    history: { loading: true, count: 0, candidates: [], cases: [], sessions: [] },
    robot: { loading: true, count: 0, candidates: [], cases: [], sessions: [] },
    robotFaq: { loading: true, count: 0, cases: [], snapshot: null },
    prompt: { loading: true, count: 0, cases: [] },
  });
  const [builtCases, setBuiltCases] = useState(() =>
    Array.isArray(initialDraft.initialCases) ? initialDraft.initialCases : [],
  );
  const [building, setBuilding] = useState(false);
  const [buildStep, setBuildStep] = useState('');
  const [buildProgress, setBuildProgress] = useState({ done: 0, total: 0, percent: 0 });
  const buildCancelRequestedRef = useRef(false);
  const [editDraft, setEditDraft] = useState(null);
  const [supplementModal, setSupplementModal] = useState(null);
  const [activePreviewSource, setActivePreviewSource] = useState('');
  const [activeCandidateSessionId, setActiveCandidateSessionId] = useState('');
  const [sourcePanelCollapsed, setSourcePanelCollapsed] = useState(false);
  const draftRef = useRef(draft);
  const excelInputRef = useRef(null);
  const savingDatasetRef = useRef(false);

  useEffect(() => {
    draftRef.current = draft;
    saveDatasetCreateDraft(draft);
  }, [draft]);

  useEffect(() => {
    if (draft.sourceType !== 'rebuild') return;
    if (!agentGroups.length) return;
    const nextGroup =
      agentGroups.find((item) => String(item.bizType) === String(draft.selectedBizType)) || agentGroups[0] || null;
    const nextAgent =
      nextGroup?.list?.find((item) => String(item.appId) === String(draft.selectedAgentId)) || nextGroup?.list?.[0];
    const patch = {};
    if (nextGroup && String(nextGroup.bizType) !== String(draft.selectedBizType)) {
      patch.selectedBizType = String(nextGroup.bizType);
    }
    if (nextAgent && String(nextAgent.appId) !== String(draft.selectedAgentId)) {
      patch.selectedAgentId = String(nextAgent.appId);
    }
    if (!draft.selectedCandidateIdsBySource || typeof draft.selectedCandidateIdsBySource !== 'object') {
      patch.selectedCandidateIdsBySource = normalizeSelectedCandidateIds();
    }
    if (!draft.selectedCandidateMessagesBySession || typeof draft.selectedCandidateMessagesBySession !== 'object') {
      patch.selectedCandidateMessagesBySession = {};
    }
    if (Object.keys(patch).length) {
      setDraft((prev) => ({ ...prev, ...patch }));
    }
  }, [
    agentGroups,
    draft.selectedBizType,
    draft.selectedAgentId,
    draft.sourceType,
    draft.selectedCandidateIdsBySource,
    draft.selectedCandidateMessagesBySession,
  ]);

  const selectedGroup = useMemo(() => {
    if (!agentGroups.length) return null;
    return agentGroups.find((item) => String(item.bizType) === String(draft.selectedBizType)) || agentGroups[0] || null;
  }, [agentGroups, draft.selectedBizType]);

  const selectedAgent = useMemo(() => {
    const list = selectedGroup?.list || [];
    return list.find((item) => String(item.appId) === String(draft.selectedAgentId)) || list[0] || null;
  }, [selectedGroup, draft.selectedAgentId]);

  const selectedAgentName = useMemo(() => getAgentDisplayName(selectedAgent || {}), [selectedAgent]);
  const selectedAgentDesc = useMemo(
    () => getAgentDisplayDesc(selectedAgent || {}, selectedAgentDetail || {}),
    [selectedAgent, selectedAgentDetail],
  );
  const datasetSanitizeAgentContext = useMemo(
    () => ({
      name: selectedAgentName,
      agentName: selectedAgentName,
      desc: selectedAgentDesc,
      prompt: getPromptContent(selectedAgentDetail || selectedAgent || {}),
      agentDetail: selectedAgentDetail || selectedAgent || {},
    }),
    [selectedAgent, selectedAgentDesc, selectedAgentDetail, selectedAgentName],
  );

  const candidateSessions = useMemo(() => {
    const historySessions = sourceData.history.sessions || [];
    const robotSessions = sourceData.robot.sessions || [];
    const sessions =
      draft.rebuildCandidateSourceKey === 'history'
        ? historySessions
        : draft.rebuildCandidateSourceKey === 'robot'
          ? robotSessions
          : [...historySessions, ...robotSessions];

    const sessionMap = new Map();
    sessions.forEach((session) => {
      if (!session?.id || !Array.isArray(session.messages) || !session.messages.length) return;
      if (!sessionMap.has(session.id)) {
        sessionMap.set(session.id, session);
        return;
      }
      const current = sessionMap.get(session.id);
      const messageMap = new Map();
      [...(current.messages || []), ...session.messages].forEach((message, index) => {
        const messageKey =
          message.messageId ||
          `${message.role}-${message.time || message.sortValue || index}-${String(message.text || '')}`.slice(0, 180);
        if (!messageMap.has(messageKey)) {
          messageMap.set(messageKey, message);
        }
      });
      sessionMap.set(session.id, {
        ...current,
        ...session,
        title: session.title || current.title,
        customer: session.customer || current.customer,
        time: session.time || current.time,
        isEffective: current.isEffective === true || session.isEffective === true,
        messages: Array.from(messageMap.values()),
      });
    });

    return Array.from(sessionMap.values());
  }, [draft.rebuildCandidateSourceKey, sourceData.history.sessions, sourceData.robot.sessions]);

  useEffect(() => {
    if (!candidateSessions.length) {
      setActiveCandidateSessionId('');
      return;
    }
    if (!candidateSessions.some((session) => session.id === activeCandidateSessionId)) {
      setActiveCandidateSessionId(candidateSessions[0].id);
    }
  }, [activeCandidateSessionId, candidateSessions]);

  const activeCandidateSession = useMemo(() => {
    if (!candidateSessions.length) return null;
    return candidateSessions.find((session) => session.id === activeCandidateSessionId) || candidateSessions[0] || null;
  }, [activeCandidateSessionId, candidateSessions]);

  const selectedCandidateMessagesBySession = useMemo(
    () => normalizeSelectedCandidateMessages(draft.selectedCandidateMessagesBySession),
    [draft.selectedCandidateMessagesBySession],
  );

  const selectedCandidateSessionDetails = useMemo(() => {
    return candidateSessions
      .map((session) => {
        const selection = selectedCandidateMessagesBySession[session.id];
        if (!selection) return null;
        const messages = getSessionMessages(session);
        const questionMessage = messages.find(
          (message, index) =>
            message.role === 'user' && getCandidateMessageId(message, index) === selection.questionMessageId,
        );
        const answerMessage = messages.find((message, index) => {
          const answerMatched = getCandidateMessageId(message, index) === selection.answerMessageId;
          return answerMatched && (message.role === 'staff' || message.role === 'robot');
        });
        if (!questionMessage && !answerMessage) return null;
        const sourceKey =
          answerMessage?.role === 'robot' ? 'robot' : answerMessage?.role === 'staff' ? 'history' : selection.sourceKey;
        const userMessageId = questionMessage ? getCandidateMessageId(questionMessage, questionMessage.index) : '';
        const answerMessageId = answerMessage ? getCandidateMessageId(answerMessage, answerMessage.index) : '';
        const selectionId =
          questionMessage && answerMessage ? getCandidateSelectionId(sourceKey, session.id, userMessageId) : session.id;
        const question = selection.questionText || questionMessage?.text || '';
        const answer = selection.answerText || answerMessage?.text || '';
        return {
          id: selectionId,
          selectionId,
          sourceKey,
          sessionId: session.id,
          customer: session.customer,
          time: questionMessage?.time || answerMessage?.time || session.time,
          question,
          answer,
          standardAnswer: answer,
          answerRole: answerMessage?.role || sourceKey,
          userMessageId,
          answerMessageId,
          complete: Boolean(question && answer),
        };
      })
      .filter(Boolean);
  }, [candidateSessions, selectedCandidateMessagesBySession]);

  const selectedCandidatePairDetails = useMemo(
    () => selectedCandidateSessionDetails.filter((item) => item.complete),
    [selectedCandidateSessionDetails],
  );

  const selectedCandidateSessionDetailMap = useMemo(
    () =>
      selectedCandidateSessionDetails.reduce((acc, item) => {
        acc[item.sessionId] = item;
        return acc;
      }, {}),
    [selectedCandidateSessionDetails],
  );

  const currentPairs = useMemo(
    () => normalizeCasePairsBySource(draft.sourceType, draft, selectedCandidatePairDetails),
    [draft, selectedCandidatePairDetails],
  );

  const isRebuildMode = draft.sourceType === 'rebuild';
  const isRebuildPreviewStage = isRebuildMode && draft.rebuildStage === 'preview';

  const rebuildSupplementCases = useMemo(() => {
    if (!isRebuildPreviewStage) return [];
    const manualPairs = normalizeCasePairsBySource('manual', draft, []);
    const excelPairs = normalizeCasePairsBySource('excel', draft, []);
    const historySupplementPairs = normalizeCasePairsBySource('historySupplement', draft, []);
    return [
      ...buildCasesFromPairs(manualPairs, 'manual'),
      ...buildCasesFromPairs(excelPairs, 'excel'),
      ...buildCasesFromPairs(historySupplementPairs, 'historySupplement'),
    ];
  }, [draft, isRebuildPreviewStage]);

  const previewCases = useMemo(() => {
    const nextCases = isRebuildPreviewStage
      ? [...builtCases, ...rebuildSupplementCases]
      : buildPreviewCases(draft.sourceType, currentPairs, builtCases);
    return sanitizeDatasetCases(nextCases, datasetSanitizeAgentContext);
  }, [
    builtCases,
    currentPairs,
    datasetSanitizeAgentContext,
    draft.sourceType,
    isRebuildPreviewStage,
    rebuildSupplementCases,
  ]);

  const previewSourceGroups = useMemo(() => groupPreviewCasesBySource(previewCases), [previewCases]);
  const previewSourceSummary = useMemo(() => getSourceSummary(previewCases), [previewCases]);
  const overviewDistributionStats = useMemo(() => {
    const countMap = previewCases.reduce((acc, item) => {
      acc[item.type] = (acc[item.type] || 0) + 1;
      return acc;
    }, {});
    return overviewDistributionMeta.map((item) => ({
      ...item,
      count: countMap[item.key] || 0,
      percent: previewCases.length ? Math.round(((countMap[item.key] || 0) / previewCases.length) * 100) : 0,
    }));
  }, [previewCases]);
  const overviewSourceStats = useMemo(() => {
    const sourceCountMap = previewSourceSummary.reduce((acc, item) => {
      acc[item.key] = item.count;
      return acc;
    }, {});
    return [
      { key: 'total', label: '总用例数', count: previewCases.length },
      { key: 'history', label: SOURCE_META.history.label, count: sourceCountMap.history || 0 },
      { key: 'robot', label: SOURCE_META.robot.label, count: sourceCountMap.robot || 0 },
      { key: 'robotFaq', label: '机器人FAQ', count: sourceCountMap.robotFaq || 0 },
      { key: 'prompt', label: 'Agent提示词', count: sourceCountMap.prompt || 0 },
      { key: 'manual', label: SOURCE_LABELS.manual, count: sourceCountMap.manual || 0 },
      { key: 'excel', label: '导入 Excel', count: sourceCountMap.excel || 0 },
      {
        key: 'historySupplement',
        label: SOURCE_LABELS.historySupplement,
        count: sourceCountMap.historySupplement || 0,
      },
    ];
  }, [previewCases.length, previewSourceSummary]);

  useEffect(() => {
    if (!previewSourceGroups.length) {
      setActivePreviewSource('');
      return;
    }
    if (!previewSourceGroups.some((group) => group.source === activePreviewSource)) {
      setActivePreviewSource(previewSourceGroups[0].source);
    }
  }, [activePreviewSource, previewSourceGroups]);

  const activePreviewGroup = useMemo(() => {
    if (!previewSourceGroups.length) return null;
    return previewSourceGroups.find((group) => group.source === activePreviewSource) || previewSourceGroups[0] || null;
  }, [activePreviewSource, previewSourceGroups]);

  const currentCasesForSave =
    draft.sourceType === 'rebuild'
      ? isRebuildPreviewStage
        ? previewCases
        : builtCases
      : buildCasesFromPairs(currentPairs, draft.sourceType);
  const canSave = Boolean(draft.name.trim() && currentCasesForSave.length);
  const canBuildRebuild = Boolean(draft.selectedSourceKeys?.length && selectedAgent && !building);

  const closeSupplementModal = useCallback(() => {
    setSupplementModal(null);
  }, []);

  const goBackToDatasetList = useCallback(() => {
    const targetPath = routesMap.datasetManagement?.path || '/evaluation-center/dataset-management';
    try {
      historyMethods?.replace?.(targetPath);
    } catch (_error) {
      navigate(targetPath, { replace: true });
    }
    window.setTimeout(() => {
      const currentPath = window.location.pathname;
      const currentHash = window.location.hash.replace(/^#/, '');
      const stillInCreatePage =
        currentPath.includes('/evaluation-center/dataset-management/create') ||
        currentHash.includes('/evaluation-center/dataset-management/create');
      if (stillInCreatePage) {
        navigate(targetPath, { replace: true });
      }
      if (stillInCreatePage && window.history?.replaceState) {
        window.history.replaceState({}, '', targetPath);
        window.dispatchEvent(new Event('popstate'));
      }
    }, 80);
  }, [historyMethods, navigate, routesMap.datasetManagement?.path]);

  const handleBackToList = useCallback(() => {
    closeSupplementModal();
    goBackToDatasetList();
  }, [closeSupplementModal, goBackToDatasetList]);

  const updateDraft = (patch) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  };

  const updateRobotFaqFilters = (patch) => {
    const nextRobotIds =
      patch.selectedRobotFaqRobotIds !== undefined
        ? patch.selectedRobotFaqRobotIds
        : draftRef.current.selectedRobotFaqRobotIds || [];
    const nextCategoryIds =
      patch.selectedRobotFaqCategoryIds !== undefined
        ? patch.selectedRobotFaqCategoryIds
        : draftRef.current.selectedRobotFaqCategoryIds || [];
    const snapshot = sourceData.robotFaq.snapshot || { records: [] };
    const filteredSnapshot = filterRobotFaqSnapshot(snapshot, nextRobotIds, nextCategoryIds);
    const agentContext = {
      name: selectedAgentName,
      agentName: selectedAgentName,
      desc: selectedAgentDesc,
      prompt: getPromptContent(selectedAgentDetail || selectedAgent || {}),
      agentDetail: selectedAgentDetail || selectedAgent || {},
    };
    const robotFaqCases = buildRobotFaqCasesFromSnapshot(
      filteredSnapshot,
      agentContext,
      selectedAgentDetail || selectedAgent || {},
      selectedAgent || {},
    );
    updateDraft(patch);
    setSourceData((prev) => ({
      ...prev,
      robotFaq: {
        ...prev.robotFaq,
        loading: false,
        count: robotFaqCases.length,
        cases: robotFaqCases,
      },
    }));
  };

  const updateCandidateMessageSelection = useCallback(
    ({ sessionId, sourceKey, messageType, messageId, messageText, checked }) => {
      setDraft((prev) => {
        const nextSelections = normalizeSelectedCandidateMessages(prev.selectedCandidateMessagesBySession);
        const current = nextSelections[sessionId] || {
          sourceKey,
          questionMessageId: '',
          answerMessageId: '',
          questionText: '',
          answerText: '',
        };
        const nextSelection = {
          ...current,
          sourceKey: sourceKey || current.sourceKey || 'history',
        };

        if (messageType === 'question') {
          nextSelection.questionMessageId = checked ? messageId : '';
          nextSelection.questionText = checked ? messageText : '';
        }
        if (messageType === 'answer') {
          nextSelection.answerMessageId = checked ? messageId : '';
          nextSelection.answerText = checked ? messageText : '';
          nextSelection.sourceKey = sourceKey || nextSelection.sourceKey;
        }

        if (!nextSelection.questionMessageId && !nextSelection.answerMessageId) {
          delete nextSelections[sessionId];
        } else {
          nextSelections[sessionId] = nextSelection;
        }

        return {
          ...prev,
          selectedCandidateMessagesBySession: nextSelections,
          selectedCandidateIdsBySource: normalizeSelectedCandidateIds(),
          selectedHistoryCandidateIds: [],
        };
      });
    },
    [],
  );

  const updateCandidateSelectedText = useCallback((sessionId, field, value) => {
    setDraft((prev) => {
      const nextSelections = normalizeSelectedCandidateMessages(prev.selectedCandidateMessagesBySession);
      if (!nextSelections[sessionId]) return prev;
      nextSelections[sessionId] = {
        ...nextSelections[sessionId],
        [field]: value,
      };
      return {
        ...prev,
        selectedCandidateMessagesBySession: nextSelections,
      };
    });
  }, []);

  const loadAgentList = useCallback(async () => {
    setLoadingAgents(true);
    setAgentNotice({ type: 'info', text: '正在读取 Agent 应用列表...' });
    try {
      const { groups, errors } = await fetchAllAgentList();
      setAgentGroups(groups);
      const nextGroup = groups.find((item) => String(item.bizType) === '0') || groups[0] || null;
      const nextAgent = nextGroup?.list?.[0] || null;
      setDraft((prev) => ({
        ...prev,
        selectedBizType: prev.selectedBizType === '0' ? prev.selectedBizType : String(nextGroup?.bizType ?? '0'),
        selectedAgentId:
          prev.selectedBizType === '0' && prev.selectedAgentId ? prev.selectedAgentId : String(nextAgent?.appId || ''),
      }));
      if (errors.length) {
        setAgentNotice({
          type: 'warning',
          text: errors.map((item) => `${item.label}：${item.message}`).join('；'),
        });
      } else {
        setAgentNotice({
          type: 'success',
          text: `已加载 ${groups.length} 个 Agent 应用，选中目标 Agent 后即可实时获取最新数据源。`,
        });
      }
    } catch (error) {
      setAgentNotice({
        type: 'error',
        text: error?.message || '读取 Agent 列表失败，请稍后重试。',
      });
    } finally {
      setLoadingAgents(false);
    }
  }, []);

  const loadRebuildSourceData = useCallback(
    async ({ silent = false } = {}) => {
      if (!selectedAgent) return null;
      const agentDetail = await withTimeout(fetchAgentDetail(selectedAgent.appId), AGENT_DETAIL_TIMEOUT_MS, null);
      const mergedAgentDetail = agentDetail || selectedAgent || {};
      const nextAgentContext = {
        name: getAgentDisplayName(selectedAgent),
        agentName: getAgentDisplayName(selectedAgent),
        desc: getAgentDisplayDesc(selectedAgent, mergedAgentDetail),
        prompt: getPromptContent(mergedAgentDetail || selectedAgent || {}),
        workflowName:
          mergedAgentDetail?.workflowName || mergedAgentDetail?.workflowNames?.[0] || selectedAgent?.workflowName || '',
        workflowNames: mergedAgentDetail?.workflowNames || selectedAgent?.workflowNames || [],
        agentDetail: mergedAgentDetail,
      };
      setSourceData((prev) => ({
        history: { ...prev.history, loading: true },
        robot: { ...prev.robot, loading: true },
        robotFaq: { ...prev.robotFaq, loading: true },
        prompt: { ...prev.prompt, loading: true },
      }));

      const promptCases = buildPromptCasesFromDetail(mergedAgentDetail);
      const promptCharCount = String(getPromptContent(mergedAgentDetail)).length;
      const promptData = {
        loading: false,
        count: promptCharCount,
        cases: promptCases,
      };
      setSourceData((prev) => ({
        ...prev,
        prompt: promptData,
      }));

      const defaultHistoryRange = getDefaultHistoryRange();
      const historyRange = {
        startDate: draftRef.current.historyRangeStart || defaultHistoryRange.startDate,
        endDate: draftRef.current.historyRangeEnd || defaultHistoryRange.endDate,
      };
      const historyDataPromise = withTimeout(
        fetchRecentHistorySessions(historyRange),
        HISTORY_SOURCE_TIMEOUT_MS,
        getMockRecentHistorySessions(),
        '历史会话读取超时',
      ).then((sessions) => {
        const normalizedSessions = sessions.length ? sessions : getMockRecentHistorySessions();
        const historySelections = buildHistorySelectionsFromSessions(
          normalizedSessions,
          120,
          {
            ...nextAgentContext,
          },
          'staff',
        );
        const robotSelections = buildHistorySelectionsFromSessions(
          normalizedSessions,
          120,
          {
            ...nextAgentContext,
          },
          'robot',
        );
        const historyCases = buildHistoryCasesFromSelections(historySelections, normalizedSessions);
        const robotCases = buildHistoryCasesFromSelections(robotSelections, normalizedSessions);
        if (historySelections.length) {
          addStoredHistoryCandidates(historySelections);
        }
        const historyData = {
          loading: false,
          count: historySelections.length,
          candidates: historySelections,
          cases: historyCases,
          sessions: normalizedSessions,
        };
        const robotData = {
          loading: false,
          count: robotSelections.length,
          candidates: robotSelections,
          cases: robotCases,
          sessions: normalizedSessions,
        };
        setSourceData((prev) => ({
          ...prev,
          history: historyData,
          robot: robotData,
        }));
        return { history: historyData, robot: robotData };
      });

      const robotFaqDataPromise = withTimeout(
        fetchRobotFaqSnapshot({ pageSize: 1000, maxPages: 1 }),
        ROBOT_FAQ_TIMEOUT_MS,
        { records: [], total: 0, loaded: 0, warning: '机器人 FAQ 读取超时' },
        '机器人 FAQ 读取超时',
      ).then(async (robotFaqSnapshot) => {
        const filterOptions = await fetchRobotFaqFilterOptions(robotFaqSnapshot.records || []);
        const filteredRobotFaqSnapshot = filterRobotFaqSnapshot(
          robotFaqSnapshot,
          draftRef.current.selectedRobotFaqRobotIds,
          draftRef.current.selectedRobotFaqCategoryIds,
        );
        const robotFaqCases = buildRobotFaqCasesFromSnapshot(
          filteredRobotFaqSnapshot,
          nextAgentContext,
          mergedAgentDetail,
          selectedAgent,
        );
        const robotFaqData = {
          loading: false,
          count: robotFaqCases.length,
          cases: robotFaqCases,
          snapshot: robotFaqSnapshot,
          filterOptions,
        };
        setSourceData((prev) => ({
          ...prev,
          robotFaq: robotFaqData,
        }));
        return { robotFaq: robotFaqData };
      });

      const [historyResult, robotFaqResult] = await Promise.all([historyDataPromise, robotFaqDataPromise]);

      const nextSourceData = {
        ...historyResult,
        ...robotFaqResult,
        prompt: promptData,
      };

      setSelectedAgentDetail(mergedAgentDetail);
      setSourceData(nextSourceData);
      if (!silent) {
        setAgentNotice({
          type: 'success',
          text: `已同步 ${selectedAgentName} 的最新数据源，可以继续勾选并搭建测试集。`,
        });
      }
      return {
        agentDetail: mergedAgentDetail,
        agentContext: nextAgentContext,
        ...nextSourceData,
      };
    },
    [selectedAgent, selectedAgentName],
  );

  useEffect(() => {
    loadAgentList();
    // 只在初始化时拉起一次 Agent 列表。
    // 后续切换通过下拉框触发，不额外干预。
    // 这里不依赖外部数据，避免重复请求。
  }, [loadAgentList]);

  useEffect(() => {
    if (draft.sourceType !== 'rebuild') return;
    if (!selectedAgent) return;
    loadRebuildSourceData({ silent: true });
    if (!draft.editingDatasetId) {
      setBuiltCases([]);
    }
    setEditDraft(null);
  }, [draft.editingDatasetId, draft.sourceType, loadRebuildSourceData, selectedAgent]);

  const updateManualRow = (rowId, patch) => {
    setDraft((prev) => ({
      ...prev,
      manualRows: (prev.manualRows || []).map((item) => (item.id === rowId ? { ...item, ...patch } : item)),
    }));
  };

  const removeManualRow = (rowId) => {
    setDraft((prev) => {
      const nextRows = (prev.manualRows || []).filter((item) => item.id !== rowId);
      return {
        ...prev,
        manualRows: nextRows.length ? nextRows : [createDraftRow()],
      };
    });
  };

  const activateSupplementPreview = (source) => {
    updateDraft({ rebuildStage: 'preview' });
    setActivePreviewSource(source);
  };

  const completeManualSupplement = () => {
    activateSupplementPreview('manual');
    closeSupplementModal();
  };

  const completeExcelSupplement = () => {
    activateSupplementPreview('excel');
    closeSupplementModal();
  };

  const handleHistorySupplementImport = () => {
    const rows = selectedCandidatePairDetails
      .map((item) => ({
        id: `history-supplement-${item.sessionId || 'session'}-${item.userMessageId || item.id || createId('row')}`,
        userQuestion: String(item.question || '').trim(),
        standardAnswer: String(item.standardAnswer || item.answer || '').trim(),
        type: item.type || 'positive',
      }))
      .filter((item) => item.userQuestion && item.standardAnswer);

    if (!rows.length) {
      Modal.warning({
        title: '请先选择内容',
        content: '请在会话气泡中分别勾选“用户问题”和“标准答案”，再抽取到测试集。',
      });
      return;
    }

    setDraft((prev) => {
      const existedRows = Array.isArray(prev.historySupplementRows) ? prev.historySupplementRows : [];
      const rowMap = new Map(existedRows.map((item) => [item.id, item]));
      rows.forEach((item) => {
        rowMap.set(item.id, item);
      });
      return {
        ...prev,
        rebuildStage: 'preview',
        historySupplementRows: Array.from(rowMap.values()),
        selectedCandidateIdsBySource: normalizeSelectedCandidateIds(),
        selectedCandidateMessagesBySession: {},
        selectedHistoryCandidateIds: [],
      };
    });
    setActivePreviewSource('historySupplement');
    closeSupplementModal();
  };

  const importExcelFile = async (file) => {
    if (!file) return;
    updateDraft({ excelTip: `正在解析 ${file.name}...` });
    try {
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: 'array' });
      const rows = parseExcelPairs(workbook);
      updateDraft({
        excelRows: rows,
        rebuildStage: 'preview',
        excelTip: rows.length ? `已解析 ${rows.length} 条问答对` : '未识别到“用户问题”和“标准答案”列',
      });
      setActivePreviewSource('excel');
      if (!draft.name.trim()) {
        updateDraft({ name: file.name.replace(/\.(xlsx|xls)$/i, '') || 'Excel 导入测试集' });
      }
    } catch (error) {
      updateDraft({
        excelRows: [],
        excelTip: error?.message || 'Excel 解析失败',
      });
    }
  };

  const handleExcelFile = async (event) => {
    await importExcelFile(event.target.files?.[0]);
    event.target.value = '';
  };

  const downloadExcelTemplate = () => {
    const worksheet = XLSX.utils.aoa_to_sheet([['用户问题', '标准答案']]);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, '测试集模板');
    XLSX.writeFile(workbook, '测试集导入模板.xlsx');
  };

  const exportPreviewCases = () => {
    if (!previewCases.length) return;
    const rows = previewCases.map((caseItem) => {
      const turn = getSingleTurn(caseItem);
      return [
        turn.userQuestion || '',
        turn.standardAnswer || '',
        DISTRIBUTION_LABELS[caseItem.type] || caseItem.type || '',
      ];
    });
    const worksheet = XLSX.utils.aoa_to_sheet([['用户问题', '标准答案', '用例分布'], ...rows]);
    worksheet['!cols'] = [{ wch: 48 }, { wch: 72 }, { wch: 18 }];
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, '测试集详情');
    XLSX.writeFile(workbook, `${draft.name.trim() || '测试集详情'}-${getNowLabel().replace(/[: ]/g, '-')}.xlsx`);
  };

  const saveDataset = () => {
    if (savingDatasetRef.current) return;
    if (!draft.name.trim()) {
      Modal.warning({
        title: '请完善测试集信息',
        content: '请先填写测试集名称。',
      });
      return;
    }
    if (!currentCasesForSave.length) {
      Modal.warning({
        title: '无法保存测试集',
        content:
          draft.sourceType === 'rebuild'
            ? '请先完成测试集搭建，或勾选至少一种来源后再保存。'
            : '请至少补充一条可保存的测试数据。',
      });
      return;
    }
    try {
      savingDatasetRef.current = true;
      const sanitizedCasesForSave = sanitizeDatasetCases(currentCasesForSave, datasetSanitizeAgentContext);
      const dataset = {
        id: draft.editingDatasetId || createId('managed-dataset'),
        name: draft.name.trim(),
        description: draft.description.trim(),
        sourceType: draft.sourceType,
        appId: draft.sourceType === 'rebuild' ? selectedAgent?.appId || '' : '',
        bizType: draft.sourceType === 'rebuild' ? (selectedGroup?.bizType ?? draft.selectedBizType ?? '') : '',
        agentName: draft.sourceType === 'rebuild' ? selectedAgentName : '',
        agentDesc: draft.sourceType === 'rebuild' ? selectedAgentDesc : '',
        createdAt: draft.originalCreatedAt || getNowLabel(),
        updatedAt: draft.editingDatasetId ? getNowLabel() : '',
        cases: sanitizedCasesForSave.map((item) => ({
          ...item,
          turns: Array.isArray(item.turns) ? item.turns : [getSingleTurn(item)],
        })),
      };
      addStoredDataset(dataset);
      clearDatasetCreateDraft();
      goBackToDatasetList();
    } catch (_error) {
      Modal.error({
        title: '保存失败',
        content: '当前测试集保存失败，请稍后重试。',
      });
    } finally {
      window.setTimeout(() => {
        savingDatasetRef.current = false;
      }, 300);
    }
  };

  const buildDataset = async () => {
    if (!selectedAgent) {
      Modal.warning({
        title: '请先选择 Agent',
        content: '重新搭建测试集时，需要先选择应用分类和对应 Agent。',
      });
      return false;
    }
    if (!draft.selectedSourceKeys.length) {
      Modal.warning({
        title: '请先选择数据来源',
        content: '至少勾选一种数据来源后，才能抽取测试集。',
      });
      return false;
    }

    buildCancelRequestedRef.current = false;
    setBuilding(true);
    setBuildStep('正在读取 Agent 配置');
    setBuildProgress({ done: 0, total: Math.max(getBuildEstimateCaseCount(), 1), percent: 3 });
    setAgentNotice({ type: 'info', text: '正在同步最新数据源...' });
    setBuiltCases([]);

    const steps = [];
    if (draft.selectedSourceKeys.includes('history')) steps.push('正在从人工会话抽取候选问题');
    if (draft.selectedSourceKeys.includes('robot')) steps.push('正在从机器人会话抽取候选问题');
    if (draft.selectedSourceKeys.includes('robotFaq')) steps.push('正在从机器人 FAQ 抽取候选问题');
    if (draft.selectedSourceKeys.includes('prompt')) steps.push('正在根据提示词、Agent 名称和描述生成约束验证用例');
    if (draft.buildRequirementText.trim()) steps.push('正在应用测试集生成要求补充');
    steps.push('正在按 50/20/10/10 目标比例整理一问一答数据集');

    const stepTimers = steps.map((step, index) =>
      window.setTimeout(() => {
        setBuildStep(step);
      }, index * 520),
    );

    try {
      const currentAgentContext = {
        name: selectedAgentName,
        agentName: selectedAgentName,
        desc: selectedAgentDesc,
        prompt: getPromptContent(selectedAgentDetail || selectedAgent || {}),
        workflowName:
          selectedAgentDetail?.workflowName ||
          selectedAgentDetail?.workflowNames?.[0] ||
          selectedAgent?.workflowName ||
          '',
        workflowNames: selectedAgentDetail?.workflowNames || selectedAgent?.workflowNames || [],
        agentDetail: selectedAgentDetail || selectedAgent || {},
      };
      const canReuseLoadedSourceData = draft.selectedSourceKeys.every(
        (sourceKey) => sourceData[sourceKey]?.loading === false,
      );
      const snapshot = canReuseLoadedSourceData
        ? {
            agentDetail: selectedAgentDetail || selectedAgent || {},
            agentContext: currentAgentContext,
            history: sourceData.history,
            robot: sourceData.robot,
            robotFaq: sourceData.robotFaq,
            prompt: sourceData.prompt,
          }
        : await loadRebuildSourceData({ silent: true });
      if (!snapshot) {
        throw new Error('当前没有可用于搭建的数据，请先选择 Agent 并等待数据源同步完成。');
      }

      const selectedHistoryCases = buildHistoryCasesFromSelections(
        selectedCandidatePairDetails.filter((item) => item.sourceKey === 'history'),
        snapshot.history.sessions || [],
      );
      const selectedRobotCases = buildHistoryCasesFromSelections(
        selectedCandidatePairDetails.filter((item) => item.sourceKey === 'robot'),
        snapshot.robot.sessions || [],
      );

      const sourceCaseMap = {
        history: selectedHistoryCases.length ? selectedHistoryCases : snapshot.history.cases,
        robot: selectedRobotCases.length ? selectedRobotCases : snapshot.robot.cases,
        robotFaq: snapshot.robotFaq.cases,
        prompt: snapshot.prompt.cases,
      };

      const sourceBuildMap = draft.selectedSourceKeys.reduce((acc, sourceKey) => {
        acc[sourceKey] = buildCasesForSources(
          [sourceKey],
          sourceCaseMap,
          snapshot.agentContext,
          draft.buildRequirementText,
        );
        return acc;
      }, {});
      const plannedTotal = Math.max(
        Object.values(sourceBuildMap).reduce((sum, sourceCases) => sum + sourceCases.length, 0),
        1,
      );
      setBuildProgress({ done: 0, total: plannedTotal, percent: 8 });

      const partialCases = [];
      for (const sourceKey of draft.selectedSourceKeys) {
        if (buildCancelRequestedRef.current) break;
        const sourceOption = DATASET_SOURCE_OPTIONS.find((item) => item.key === sourceKey);
        setBuildStep(`正在抽取${sourceOption?.title || sourceOption?.label || '当前来源'}数据`);
        const sourceCases = sourceBuildMap[sourceKey] || [];
        partialCases.push(...sourceCases);
        setBuildProgress({
          done: partialCases.length,
          total: plannedTotal,
          percent: Math.min(96, Math.round((partialCases.length / plannedTotal) * 100)),
        });
        setBuiltCases([...partialCases]);
        updateDraft({
          rebuildStage: 'preview',
          rebuildCandidateSourceKey:
            draft.rebuildCandidateSourceKey === 'all' ? sourceKey : draft.rebuildCandidateSourceKey,
        });
        await new Promise((resolve) => window.setTimeout(resolve, 650));
      }

      if (buildCancelRequestedRef.current) {
        setBuiltCases(partialCases);
        updateDraft({
          rebuildStage: 'preview',
          rebuildCandidateSourceKey:
            draft.rebuildCandidateSourceKey === 'all'
              ? partialCases[0]?.source || draft.selectedSourceKeys[0] || 'history'
              : draft.rebuildCandidateSourceKey,
        });
        setAgentNotice({
          type: 'warning',
          text: partialCases.length
            ? `已终止抽取，保留已完成的 ${partialCases.length} 条用例。`
            : '已终止抽取，尚未生成可保留的用例。',
        });
        return partialCases.length > 0;
      }

      const nextCases = buildCasesForSources(
        draft.selectedSourceKeys,
        sourceCaseMap,
        snapshot.agentContext,
        draft.buildRequirementText,
      );
      setBuiltCases(nextCases);
      setBuildProgress({
        done: nextCases.length,
        total: Math.max(nextCases.length, plannedTotal),
        percent: 100,
      });
      updateDraft({
        rebuildStage: 'preview',
        rebuildCandidateSourceKey:
          draft.rebuildCandidateSourceKey === 'all' ? 'history' : draft.rebuildCandidateSourceKey,
      });

      if (!draft.name.trim() && nextCases.length) {
        updateDraft({ name: `${selectedAgentName}测试集` });
      }
      if (!nextCases.length) {
        setAgentNotice({
          type: 'warning',
          text: '当前没有抽取到可用用例，请调整来源或更换 Agent 后再试。',
        });
      } else {
        setAgentNotice({
          type: 'success',
          text: `已搭建 ${nextCases.length} 条用例，可继续预览和编辑测试集。`,
        });
      }
    } catch (error) {
      setAgentNotice({
        type: 'error',
        text: error?.message || '抽取测试集失败，请稍后重试。',
      });
      return false;
    } finally {
      stepTimers.forEach((timerId) => window.clearTimeout(timerId));
      setBuildStep('');
      setBuilding(false);
    }
    return true;
  };

  const handleBuildDataset = async () => {
    const success = await buildDataset();
    if (success) {
      closeSupplementModal();
    }
  };

  const getBuildEstimateCaseCount = () => {
    const selectedSourceCount = draft.selectedSourceKeys.reduce((sum, sourceKey) => {
      const sourceInfo = sourceData[sourceKey] || {};
      const caseCount = Array.isArray(sourceInfo.cases) ? sourceInfo.cases.length : 0;
      const count = Number(sourceInfo.count || 0);
      return sum + Math.max(caseCount, count);
    }, 0);
    return selectedSourceCount || draft.selectedSourceKeys.length * 6;
  };

  const openBuildCostEstimateConfirm = ({ isRebuildAgain = false } = {}) => {
    const estimate = createOperationEstimate(getBuildEstimateCaseCount(), {
      minSeconds: 2.8,
      maxSeconds: 6.8,
      minCredits: 0.35,
      maxCredits: 1.2,
    });
    Modal.confirm({
      title: isRebuildAgain ? '确认重新抽取测试集' : '确认开始抽取测试集',
      okText: isRebuildAgain ? '确认重新抽取' : '确认抽取',
      cancelText: '取消',
      content: renderCostEstimateContent(estimate, isRebuildAgain ? '重新抽取' : '自动抽取'),
      onOk: () => {
        window.setTimeout(handleBuildDataset, 0);
      },
    });
  };

  const openBuildDatasetConfirm = () => {
    if (!selectedAgent) {
      Modal.warning({
        title: '请先选择 Agent',
        content: '重新搭建测试集时，需要先选择应用分类和对应 Agent。',
      });
      return;
    }
    if (!draft.selectedSourceKeys.length) {
      Modal.warning({
        title: '请先选择数据来源',
        content: '至少勾选一种数据来源后，才能抽取测试集。',
      });
      return;
    }

    if (isRebuildPreviewStage) {
      Modal.confirm({
        title: '确认重新抽取数据',
        okText: '继续重新抽取',
        cancelText: '取消',
        content:
          '重新抽取数据会基于当前 Agent、数据来源和测试集生成要求重新生成测试集详情，右侧已抽取出的老数据可能会被覆盖。请先确认是否需要保留、导出或保存当前数据。',
        onOk: () => {
          window.setTimeout(() => openBuildCostEstimateConfirm({ isRebuildAgain: true }), 0);
        },
      });
      return;
    }

    openBuildCostEstimateConfirm();
  };

  const openStopBuildConfirm = () => {
    Modal.confirm({
      title: '确认终止抽取',
      content: '终止后，已经抽取出的测试集数据会继续保留，剩余未抽取的数据将不再继续执行。',
      okText: '确认终止',
      okButtonProps: { danger: true },
      cancelText: '继续抽取',
      onOk: () => {
        buildCancelRequestedRef.current = true;
        setBuildStep('正在终止抽取，已完成的数据会保留');
        setAgentNotice({
          type: 'warning',
          text: '已收到终止抽取请求，当前步骤结束后将停止继续抽取。',
        });
      },
    });
  };

  const openEditCase = (record) => {
    const turn = getSingleTurn(record);
    setEditDraft({
      id: record.id,
      originId: record.originId || record.id,
      title: record.title || '',
      source: record.source || '',
      type: record.type || '',
      userQuestion: turn.userQuestion || '',
      standardAnswer: turn.standardAnswer || '',
      executionAdvice: turn.executionAdvice || '',
    });
  };

  const removePreviewCase = (record) => {
    if (!record) return;
    const rowField = SUPPLEMENT_SOURCE_ROW_FIELDS[record.source];
    if (rowField) {
      const targetRowId = record.originId || record.id;
      const sourceRows = draftRef.current[rowField] || [];
      const hasDraftRow = sourceRows.some((item) => item.id === targetRowId);
      if (!hasDraftRow) {
        setBuiltCases((prev) => prev.filter((item) => item.id !== record.id));
        return;
      }
      setDraft((prev) => ({
        ...prev,
        [rowField]: (prev[rowField] || []).filter((item) => item.id !== targetRowId),
      }));
      return;
    }
    setBuiltCases((prev) => prev.filter((item) => item.id !== record.id));
  };

  const saveEditCase = () => {
    if (!editDraft) return;
    const rowField = SUPPLEMENT_SOURCE_ROW_FIELDS[editDraft.source];
    if (rowField) {
      const targetRowId = editDraft.originId || editDraft.id;
      const sourceRows = draftRef.current[rowField] || [];
      const hasDraftRow = sourceRows.some((item) => item.id === targetRowId);
      if (!hasDraftRow) {
        setBuiltCases((prev) =>
          prev.map((item) =>
            item.id === editDraft.id
              ? {
                  ...item,
                  title: editDraft.title || item.title,
                  source: editDraft.source || item.source,
                  type: editDraft.type || item.type,
                  turns: [
                    {
                      ...getSingleTurn(item),
                      userQuestion: editDraft.userQuestion,
                      standardAnswer: editDraft.standardAnswer,
                      executionAdvice: editDraft.executionAdvice,
                    },
                  ],
                }
              : item,
          ),
        );
        setEditDraft(null);
        return;
      }
      setDraft((prev) => ({
        ...prev,
        [rowField]: (prev[rowField] || []).map((item) =>
          item.id === targetRowId
            ? {
                ...item,
                userQuestion: editDraft.userQuestion,
                standardAnswer: editDraft.standardAnswer,
                type: editDraft.type,
              }
            : item,
        ),
      }));
      setEditDraft(null);
      return;
    }
    setBuiltCases((prev) =>
      prev.map((item) =>
        item.id === editDraft.id
          ? {
              ...item,
              title: editDraft.title || item.title,
              source: editDraft.source || item.source,
              type: editDraft.type || item.type,
              turns: [
                {
                  ...getSingleTurn(item),
                  userQuestion: editDraft.userQuestion,
                  standardAnswer: editDraft.standardAnswer,
                  executionAdvice: editDraft.executionAdvice,
                },
              ],
            }
          : item,
      ),
    );
    setEditDraft(null);
  };

  const rebuildSourceCards = SOURCE_KEYS.map((key) => SOURCE_META[key]).filter(Boolean);

  const previewColumns = [
    {
      title: '用户问题',
      dataIndex: 'turns',
      render: (_, record) => <div style={{ whiteSpace: 'pre-wrap' }}>{getSingleTurn(record).userQuestion || '-'}</div>,
    },
    {
      title: '标准答案',
      dataIndex: 'turns',
      render: (_, record) => (
        <div style={{ whiteSpace: 'pre-wrap' }}>{getSingleTurn(record).standardAnswer || '-'}</div>
      ),
    },
    {
      title: '用例分布',
      width: 180,
      render: (_, record) => (
        <Space size={[6, 6]} wrap>
          {getDistributionSummary([record]).map((item) => (
            <Tag key={item.key} color="blue">
              {item.label} {item.count}
            </Tag>
          ))}
        </Space>
      ),
    },
    {
      title: '操作',
      width: 152,
      render: (_, record) => (
        <Space size={6}>
          <Button size="small" icon={<EditOutlined />} onClick={() => openEditCase(record)}>
            编辑
          </Button>
          <Button size="small" danger onClick={() => removePreviewCase(record)}>
            删除
          </Button>
        </Space>
      ),
    },
  ];

  const excelPreviewColumns = [
    {
      title: '用户问题',
      dataIndex: 'userQuestion',
      render: (value) => <div style={{ whiteSpace: 'pre-wrap' }}>{value || '-'}</div>,
    },
    {
      title: '标准答案',
      dataIndex: 'standardAnswer',
      render: (value) => <div style={{ whiteSpace: 'pre-wrap' }}>{value || '-'}</div>,
    },
  ];

  const renderRebuildAgentPanel = () => (
    <div className="dataset-create-section dataset-rebuild-agent-bar">
      <div className="dataset-agent-grid">
        <div className="dataset-form-item">
          <label>
            <span className="dataset-required">*</span>
            应用分类
          </label>
          <Select
            value={draft.selectedBizType || undefined}
            placeholder="请选择应用分类"
            onChange={(value) => {
              const nextGroup = agentGroups.find((item) => String(item.bizType) === String(value));
              const nextAgent = nextGroup?.list?.[0];
              updateDraft({
                selectedBizType: String(value),
                selectedAgentId: nextAgent?.appId ? String(nextAgent.appId) : '',
                selectedCandidateIdsBySource: normalizeSelectedCandidateIds(),
                selectedCandidateMessagesBySession: {},
                selectedHistoryCandidateIds: [],
              });
            }}
            loading={loadingAgents}
            disabled
            options={appCategoryOptions}
          />
        </div>
        <div className="dataset-form-item">
          <label>
            <span className="dataset-required">*</span>
            选择 Agent
          </label>
          <Select
            value={draft.selectedAgentId || undefined}
            placeholder={agentGroups.length ? '请选择 Agent' : '暂无可选 Agent'}
            onChange={(value) =>
              updateDraft({
                selectedAgentId: String(value),
                selectedCandidateIdsBySource: normalizeSelectedCandidateIds(),
                selectedCandidateMessagesBySession: {},
                selectedHistoryCandidateIds: [],
              })
            }
            loading={loadingAgents}
            disabled
            options={(selectedGroup?.list || []).map((item) => ({
              value: String(item.appId),
              label: getAgentDisplayName(item),
            }))}
            showSearch
            optionFilterProp="label"
          />
        </div>
      </div>
    </div>
  );

  const renderRebuildSourcePanel = () => (
    <div
      className={`dataset-create-section dataset-rebuild-panel dataset-source-panel ${sourcePanelCollapsed ? 'collapsed' : ''}`}
    >
      <button
        type="button"
        className="dataset-source-panel-handle"
        onClick={() => setSourcePanelCollapsed((prev) => !prev)}
      >
        {sourcePanelCollapsed ? '展开' : '收起'}
      </button>
      {!sourcePanelCollapsed && (
        <>
          <div className="dataset-create-section-head">
            <div>
              <div className="dataset-create-section-title">数据来源</div>
            </div>
          </div>
          <div className="dataset-source-group">
            <div className="dataset-source-grid rebuild-source-grid rebuild-source-grid--single">
              {[
                {
                  key: 'manual',
                  icon: '✍',
                  title: '手工添加',
                  desc: '手工补充专项测试用例',
                  actionText: '添加',
                  onClick: () => setSupplementModal('manual'),
                },
                {
                  key: 'excel',
                  icon: '📄',
                  title: '导入 Excel',
                  desc: '通过表格批量导入用户问题和标准答案',
                  actionText: '导入',
                  onClick: () => setSupplementModal('excel'),
                },
                {
                  key: 'historySupplement',
                  icon: '💬',
                  title: '从历史对话抽取',
                  desc: '从历史会话中手工勾选用户问题和标准答案',
                  actionText: '抽取',
                  onClick: () => setSupplementModal('history'),
                },
              ].map((item) => (
                <div
                  key={item.key}
                  className={`dataset-source-card rebuild-source-card dataset-source-action-card ${building ? 'disabled' : ''}`}
                  onClick={() => {
                    if (building) return;
                    item.onClick();
                  }}
                  role="button"
                  tabIndex={building ? -1 : 0}
                  onKeyDown={(event) => {
                    if (building) return;
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      item.onClick();
                    }
                  }}
                >
                  <div className="dataset-source-card-head">
                    <div className="dataset-source-card-title-row">
                      <span className="dataset-source-card-action-icon">{item.icon}</span>
                      <span className="dataset-source-card-title">{item.title}</span>
                    </div>
                    <div className="dataset-source-card-count">{item.actionText}</div>
                  </div>
                  <div className="dataset-source-card-desc">{item.desc}</div>
                </div>
              ))}
            </div>
          </div>

          <div className="dataset-source-group">
            <div className="dataset-source-group-title">从历史数据中抽取</div>
            <div className="dataset-source-grid rebuild-source-grid rebuild-source-grid--single">
              {rebuildSourceCards.map((item) => {
                const active = draft.selectedSourceKeys.includes(item.key);
                const sourceCount = sourceData[item.key] || {};
                const countText = getSourceCountText(item.key, sourceCount);
                return (
                  <div
                    key={item.key}
                    className={`dataset-source-card rebuild-source-card ${active ? 'selected' : ''}`}
                    onClick={() => {
                      updateDraft({
                        selectedSourceKeys: active
                          ? draft.selectedSourceKeys.filter((key) => key !== item.key)
                          : [...draft.selectedSourceKeys, item.key],
                      });
                    }}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        updateDraft({
                          selectedSourceKeys: active
                            ? draft.selectedSourceKeys.filter((key) => key !== item.key)
                            : [...draft.selectedSourceKeys, item.key],
                        });
                      }
                    }}
                  >
                    <div className="dataset-source-card-head">
                      <div className="dataset-source-card-title-row">
                        <Checkbox checked={active} onChange={() => {}} />
                        <span className="dataset-source-card-title">{item.label}</span>
                        <Tooltip title={item.guide} placement="top">
                          <span
                            className="dataset-source-card-info"
                            onClick={(event) => {
                              event.stopPropagation();
                            }}
                          >
                            i
                          </span>
                        </Tooltip>
                      </div>
                      <div className="dataset-source-card-count">
                        <span>{countText}</span>
                        {active ? <CheckCircleFilled className="dataset-source-card-active-icon" /> : null}
                      </div>
                    </div>
                    <div className="dataset-source-card-desc">{item.desc}</div>
                    {item.key === 'robotFaq' ? (
                      <div
                        className="dataset-robot-faq-filter"
                        onClick={(event) => event.stopPropagation()}
                        onKeyDown={(event) => event.stopPropagation()}
                      >
                        <div className="dataset-robot-faq-filter-item">
                          <span>机器人</span>
                          <Select
                            mode="multiple"
                            size="small"
                            allowClear
                            maxTagCount="responsive"
                            placeholder="请选择机器人"
                            value={draft.selectedRobotFaqRobotIds || []}
                            options={sourceData.robotFaq.filterOptions?.robots || []}
                            disabled={sourceData.robotFaq.loading}
                            optionFilterProp="label"
                            onChange={(values) => updateRobotFaqFilters({ selectedRobotFaqRobotIds: values })}
                          />
                        </div>
                        <div className="dataset-robot-faq-filter-item">
                          <span>FAQ 分类</span>
                          <Select
                            mode="multiple"
                            size="small"
                            allowClear
                            maxTagCount="responsive"
                            placeholder="请选择 FAQ 分类"
                            value={draft.selectedRobotFaqCategoryIds || []}
                            options={sourceData.robotFaq.filterOptions?.categories || []}
                            disabled={sourceData.robotFaq.loading}
                            optionFilterProp="label"
                            onChange={(values) => updateRobotFaqFilters({ selectedRobotFaqCategoryIds: values })}
                          />
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>

            <div style={{ marginTop: 12 }}>
              <label className="dataset-form-label">测试集生成要求补充</label>
              <TextArea
                style={{ minHeight: 88 }}
                value={draft.buildRequirementText}
                onChange={(event) => updateDraft({ buildRequirementText: event.target.value })}
                placeholder="生成的用户问题字数要求在10个字以上，优先抽取一问一答的用例"
              />
            </div>
            <div className="dataset-source-build-action">
              {building ? (
                <Button danger block onClick={openStopBuildConfirm}>
                  终止抽取
                </Button>
              ) : (
                <Button type="primary" block disabled={!canBuildRebuild} onClick={openBuildDatasetConfirm}>
                  {isRebuildPreviewStage ? '重新抽取数据' : '立即抽取数据'}
                </Button>
              )}
            </div>
          </div>
        </>
      )}
      {sourcePanelCollapsed && (
        <div className="dataset-source-panel-collapsed-text">
          <span>数据来源 / 测试集概览</span>
        </div>
      )}
    </div>
  );

  const renderRebuildOverviewPanel = () => (
    <div className="dataset-create-section dataset-rebuild-panel dataset-rebuild-overview-panel">
      <div className="dataset-create-section-head">
        <div className="dataset-overview-title-row">
          <div className="dataset-create-section-title">测试集概览</div>
          <Tooltip title={overviewDistributionInfo} overlayClassName="dataset-overview-info-tooltip">
            <span className="dataset-source-card-info">i</span>
          </Tooltip>
        </div>
      </div>

      <div className="dataset-create-overview-grid dataset-create-overview-grid--compact dataset-create-overview-grid--inline">
        {overviewSourceStats.map((item) => (
          <div key={item.key} className="dataset-overview-card">
            <div className="dataset-overview-label">{item.label}</div>
            <div className="dataset-overview-value">{item.count}</div>
          </div>
        ))}
      </div>

      <div className="dataset-distribution-panel">
        {overviewDistributionStats.map((item) => (
          <div key={item.key} className="dataset-distribution-row">
            <div className="dataset-distribution-left">
              <span className="dataset-distribution-dot" style={{ background: item.color }} />
              {item.label}
            </div>
            <div className="dataset-distribution-right">
              {item.count} 条 · {item.percent}%
            </div>
          </div>
        ))}
      </div>
    </div>
  );

  const renderRebuildDetailPanel = () => (
    <div className="dataset-create-section dataset-rebuild-detail-panel">
      <div className="dataset-create-section-head">
        <div>
          <div className="dataset-create-section-title">测试集详情</div>
        </div>
        <div className="dataset-detail-head-actions">
          <Button disabled={!previewCases.length} onClick={exportPreviewCases}>
            导出数据
          </Button>
          <Button type="primary" disabled={!canSave} onClick={saveDataset}>
            {draft.editingDatasetId ? '保存修改' : '立即保存'}
          </Button>
        </div>
      </div>
      {building ? (
        <div className="dataset-build-progress-state">
          <div className="dataset-build-progress-title">正在对「{selectedAgentName || '当前 Agent'}」抽取测试集</div>
          <div className="dataset-build-progress-desc">{buildStep || '正在读取历史数据并生成一问一答测试用例'}</div>
          <div className="progress-bar dataset-build-progress-bar">
            <div
              className="fill fill-primary"
              style={{ width: `${Math.max(6, Math.min(buildProgress.percent || 0, 100))}%` }}
            />
          </div>
          <div className="dataset-build-progress-count">
            已完成 {buildProgress.done}/{buildProgress.total || Math.max(getBuildEstimateCaseCount(), 1)} 条用例
          </div>
          <Button danger onClick={openStopBuildConfirm}>
            终止抽取
          </Button>
        </div>
      ) : previewSourceGroups.length === 0 ? (
        <Empty description="暂无测试集详情" image={Empty.PRESENTED_IMAGE_SIMPLE} />
      ) : (
        <div className="dataset-detail-table-wrap">
          <Tabs
            className="dataset-preview-tabs"
            activeKey={activePreviewSource}
            onChange={(key) => setActivePreviewSource(key)}
            items={previewSourceGroups.map((group) => ({
              key: group.source,
              label: `${group.label} (${group.cases.length})`,
            }))}
          />
          <Table
            rowKey="id"
            pagination={{
              pageSize: 10,
              showSizeChanger: false,
              size: 'small',
              showTotal: (total) => `共 ${total} 条`,
            }}
            size="small"
            scroll={{ x: 820, y: '100%' }}
            columns={previewColumns}
            dataSource={activePreviewGroup?.cases || []}
          />
        </div>
      )}
    </div>
  );

  const renderRebuildWorkbench = () => (
    <>
      {renderRebuildAgentPanel()}
      <div className={`dataset-rebuild-workbench ${sourcePanelCollapsed ? 'source-collapsed' : ''}`}>
        <div className="dataset-rebuild-left">
          {renderRebuildSourcePanel()}
          {!sourcePanelCollapsed && renderRebuildOverviewPanel()}
        </div>
        <div className="dataset-rebuild-right">{renderRebuildDetailPanel()}</div>
      </div>
    </>
  );

  return (
    <div className="dataset-create-page">
      <div className="dataset-create-shell">
        <div className="dataset-create-header">
          <div className="dataset-create-header-left">
            <Breadcrumb>
              <Breadcrumb.Item>
                <span className="AiAgent-link" onClick={() => navigate(routesMap.datasetManagement.path)}>
                  测试集管理
                </span>
              </Breadcrumb.Item>
              <Breadcrumb.Item>{draft.editingDatasetId ? '编辑测试集' : '新建测试集'}</Breadcrumb.Item>
            </Breadcrumb>
          </div>
        </div>

        {isRebuildMode ? (
          renderRebuildWorkbench()
        ) : (
          <>
            <div className="dataset-create-section">
              <div className="dataset-create-section-head">
                <div>
                  <div className="dataset-create-section-title">测试集准备方式</div>
                </div>
              </div>

              <div className="dataset-source-step-grid">
                {DATASET_SOURCE_OPTIONS.map((item) => {
                  const active = draft.sourceType === item.key;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      className={`dataset-source-step-card ${active ? 'selected' : ''}`}
                      onClick={() => updateDraft({ sourceType: item.key })}
                    >
                      <div className="dataset-source-step-title">{item.label}</div>
                      <div className="dataset-source-step-desc">{item.desc}</div>
                    </button>
                  );
                })}
              </div>
            </div>

            {draft.sourceType === 'manual' && (
              <div className="dataset-create-section">
                <div className="dataset-create-section-head">
                  <div>
                    <div className="dataset-create-section-title">手工添加</div>
                    <div className="dataset-create-section-desc">
                      逐条填写用户问题和标准答案，适合补充专项测试用例。
                    </div>
                  </div>
                  <Button
                    size="small"
                    onClick={() => updateDraft({ manualRows: [...(draft.manualRows || []), createDraftRow()] })}
                  >
                    <PlusOutlined />
                    添加用例
                  </Button>
                </div>
                <div className="dataset-edit-list">
                  {(draft.manualRows || []).map((row, index) => (
                    <div className="dataset-edit-row" key={row.id}>
                      <div className="dataset-edit-title">
                        <span>用例 {index + 1}</span>
                        <Button size="small" type="link" danger onClick={() => removeManualRow(row.id)}>
                          删除
                        </Button>
                      </div>
                      <div className="dataset-edit-grid">
                        <TextArea
                          placeholder="用户问题"
                          value={row.userQuestion}
                          onChange={(event) => updateManualRow(row.id, { userQuestion: event.target.value })}
                          autoSize={{ minRows: 3, maxRows: 5 }}
                        />
                        <TextArea
                          placeholder="标准答案"
                          value={row.standardAnswer}
                          onChange={(event) => updateManualRow(row.id, { standardAnswer: event.target.value })}
                          autoSize={{ minRows: 3, maxRows: 5 }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {draft.sourceType === 'excel' && (
              <div className="dataset-create-section">
                <div className="dataset-create-section-head">
                  <div>
                    <div className="dataset-create-section-title">Excel 导入</div>
                    <div className="dataset-create-section-desc">
                      下载模板后拖拽或上传本地文件，系统会自动解析“用户问题”和“标准答案”。
                    </div>
                  </div>
                  <Button onClick={downloadExcelTemplate}>下载模板</Button>
                </div>
                <div className="dataset-template-tip">模板字段：用户问题、标准答案</div>
                <label
                  className="dataset-excel-dropzone"
                  onDragOver={(event) => {
                    event.preventDefault();
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    importExcelFile(event.dataTransfer.files?.[0]);
                  }}
                >
                  <input
                    ref={excelInputRef}
                    type="file"
                    accept=".xlsx,.xls"
                    style={{ display: 'none' }}
                    onChange={handleExcelFile}
                  />
                  <UploadOutlined className="dataset-excel-upload-icon" />
                  <div className="dataset-excel-drop-title">拖拽 Excel 到这里，或点击上传</div>
                  <div className="dataset-excel-drop-desc">
                    仅读取第一个工作表；第一列为用户问题，第二列为标准答案。
                  </div>
                </label>
                <div className="dataset-import-tip">
                  {draft.excelTip || '表格需包含“用户问题/客户问题/question”和“标准答案/人工回复/answer”等列。'}
                </div>
              </div>
            )}

            <div className="dataset-create-section">
              <div className="dataset-create-section-head">
                <div>
                  <div className="dataset-create-section-title">预览 / 编辑测试集</div>
                </div>
                <div className="dataset-selected-count">共 {previewCases.length} 条</div>
              </div>
              {previewSourceGroups.length === 0 ? (
                <Empty description="暂无数据，请先完成搭建" image={Empty.PRESENTED_IMAGE_SIMPLE} />
              ) : (
                previewSourceGroups.map((group) => (
                  <div key={group.source} className="dataset-create-section dataset-create-section--nested">
                    <div className="dataset-create-section-head">
                      <div>
                        <div className="dataset-create-section-title">{group.label}</div>
                      </div>
                      <div className="dataset-selected-count">{group.cases.length} 条</div>
                    </div>
                    <Table
                      rowKey="id"
                      pagination={false}
                      size="small"
                      scroll={{ x: 980 }}
                      columns={previewColumns}
                      dataSource={group.cases}
                    />
                  </div>
                ))
              )}
            </div>
          </>
        )}

        <Modal
          title={
            <div className="dataset-modal-header">
              <span>从历史会话抽取测试集</span>
            </div>
          }
          open={supplementModal === 'history'}
          width={1360}
          destroyOnClose={false}
          footer={[
            <Button key="cancel" onClick={closeSupplementModal}>
              取消
            </Button>,
            <Button
              key="submit"
              type="primary"
              disabled={!selectedCandidatePairDetails.length}
              onClick={handleHistorySupplementImport}
            >
              抽取到测试集
            </Button>,
          ]}
          onCancel={closeSupplementModal}
          className="dataset-history-modal"
        >
          <div className="dataset-history-toolbar">
            <div className="dataset-history-date-filter">
              <span>时间范围</span>
              <Input
                type="date"
                value={draft.historyRangeStart || getDefaultHistoryRange().startDate}
                onChange={(event) => updateDraft({ historyRangeStart: event.target.value })}
              />
              <span className="dataset-history-date-separator">至</span>
              <Input
                type="date"
                value={draft.historyRangeEnd || getDefaultHistoryRange().endDate}
                onChange={(event) => updateDraft({ historyRangeEnd: event.target.value })}
              />
              <Radio.Group
                optionType="button"
                buttonStyle="solid"
                value={draft.rebuildCandidateSourceKey}
                onChange={(event) => updateDraft({ rebuildCandidateSourceKey: event.target.value })}
                options={candidateSourceOptions.map((item) => ({ label: item.label, value: item.key }))}
              />
              <span className="dataset-history-sync-tip">企业历史会话已完成自动同步。</span>
            </div>
          </div>
          <div className="dataset-history-layout">
            <div className="dataset-history-sessions">
              <div className="dataset-history-panel-title">
                会话列表
                <span>{candidateSessions.length} 个 Session</span>
              </div>
              {candidateSessions.length === 0 ? (
                <Empty description="暂无可抽取会话" image={Empty.PRESENTED_IMAGE_SIMPLE} />
              ) : (
                candidateSessions.map((session) => {
                  const selectedSession = selectedCandidateSessionDetailMap[session.id];
                  const active = session.id === activeCandidateSessionId;
                  return (
                    <button
                      type="button"
                      key={session.id}
                      className={`dataset-history-session ${active ? 'selected' : ''}`}
                      onClick={() => setActiveCandidateSessionId(session.id)}
                    >
                      <div className="dataset-history-session-id">{session.id}</div>
                      <div className="dataset-history-session-meta">
                        <span>进线时间：{session.time || '-'}</span>
                      </div>
                      <div className="dataset-history-session-footer">
                        <Tag color="blue">{session.messages?.length || 0} 条消息</Tag>
                        {selectedSession ? (
                          <Tag color={selectedSession.complete ? 'green' : 'orange'}>
                            {selectedSession.complete ? '已选择' : '待补全'}
                          </Tag>
                        ) : null}
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            <div className="dataset-history-conversation">
              <div className="dataset-history-panel-title">
                会话记录
                <span>{activeCandidateSession?.id || '未选择 Session'}</span>
              </div>
              {!activeCandidateSession ? (
                <Empty description="请选择左侧会话" image={Empty.PRESENTED_IMAGE_SIMPLE} />
              ) : (
                <div className="dataset-history-message-list">
                  {getSessionMessages(activeCandidateSession).map((message, messageIndex) => {
                    const isUser = message.role === 'user';
                    const isRobot = message.role === 'robot';
                    const speakerName = message.speaker || (isUser ? '访客' : isRobot ? '机器人' : '人工座席');
                    const speakerTime = message.time || '-';
                    const messageId = getCandidateMessageId(message, messageIndex);
                    const answerSourceKey = isRobot ? 'robot' : 'history';
                    const currentSessionSelection = selectedCandidateMessagesBySession[activeCandidateSession.id] || {};
                    const canSelectMessage = isUser || message.role === 'staff' || message.role === 'robot';
                    const checked = isUser
                      ? currentSessionSelection.questionMessageId === messageId
                      : currentSessionSelection.answerMessageId === messageId &&
                        currentSessionSelection.sourceKey === answerSourceKey;
                    return (
                      <div
                        key={message.messageId || `${message.role}-${messageIndex}`}
                        className={`dataset-history-bubble-row ${message.role}`}
                      >
                        <div className="dataset-history-message-identity">
                          <div className={`dataset-history-avatar ${message.role}`}>
                            {isUser ? '访' : isRobot ? '机' : '人'}
                          </div>
                        </div>
                        <div className="dataset-history-bubble-body">
                          <div className="dataset-history-message-name">{speakerName}</div>
                          <div className={`dataset-history-bubble ${message.role}`}>
                            <div className="dataset-history-bubble-text">{message.text}</div>
                          </div>
                          <div className="dataset-history-bubble-footer">
                            <span className="dataset-history-message-time">{speakerTime}</span>
                            {canSelectMessage ? (
                              <Checkbox
                                className="dataset-history-bubble-check"
                                checked={checked}
                                onChange={(event) =>
                                  updateCandidateMessageSelection({
                                    sessionId: activeCandidateSession.id,
                                    sourceKey: isUser
                                      ? currentSessionSelection.sourceKey ||
                                        draft.rebuildCandidateSourceKey ||
                                        'history'
                                      : answerSourceKey,
                                    messageType: isUser ? 'question' : 'answer',
                                    messageId,
                                    messageText: message.text,
                                    checked: event.target.checked,
                                  })
                                }
                              >
                                {isUser ? '用户问题' : '标准答案'}
                              </Checkbox>
                            ) : null}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="dataset-history-selected">
              <div className="dataset-history-panel-title">
                已选内容
                <span>{selectedCandidateSessionDetails.length} 条</span>
              </div>
              {selectedCandidateSessionDetails.length === 0 ? (
                <Empty description="还没有勾选内容" image={Empty.PRESENTED_IMAGE_SIMPLE} />
              ) : (
                <div className="dataset-history-selected-list">
                  {selectedCandidateSessionDetails.map((item) => (
                    <div
                      key={item.sessionId}
                      className={`dataset-history-selected-session ${item.complete ? '' : 'incomplete'}`}
                    >
                      <div className="dataset-history-selected-session-title">
                        <strong>{item.sessionId}</strong>
                      </div>
                      <div className="dataset-history-selected-item">
                        <div className="dataset-history-selected-field">
                          <span>用户问题</span>
                          <TextArea
                            className="dataset-history-selected-textarea"
                            value={item.question}
                            placeholder="未选择用户问题"
                            rows={3}
                            onChange={(event) =>
                              updateCandidateSelectedText(item.sessionId, 'questionText', event.target.value)
                            }
                          />
                        </div>
                        <div className="dataset-history-selected-field">
                          <span>标准答案</span>
                          <TextArea
                            className="dataset-history-selected-textarea"
                            value={item.answer}
                            placeholder="未选择标准答案"
                            rows={4}
                            onChange={(event) =>
                              updateCandidateSelectedText(item.sessionId, 'answerText', event.target.value)
                            }
                          />
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </Modal>

        {!isRebuildMode && (
          <div className="dataset-create-bottom-bar">
            <div className="dataset-create-bottom-bar-info">请确认当前测试集内容后再保存。</div>
            <div className="dataset-create-bottom-bar-actions">
              <Button disabled={building} onClick={handleBackToList}>
                返回上一步
              </Button>
              <Button type="primary" disabled={!canSave} onClick={saveDataset}>
                保存
              </Button>
            </div>
          </div>
        )}

        <Modal
          title="手工添加"
          open={supplementModal === 'manual'}
          width={980}
          destroyOnClose={false}
          okText="完成"
          cancelText="关闭"
          onOk={completeManualSupplement}
          onCancel={closeSupplementModal}
        >
          <div className="dataset-create-section dataset-create-section--nested" style={{ marginBottom: 0 }}>
            <div className="dataset-edit-list" style={{ maxHeight: 460 }}>
              {(draft.manualRows || []).map((row, index) => (
                <div className="dataset-edit-row" key={row.id}>
                  <div className="dataset-edit-title">
                    <span>用例 {index + 1}</span>
                    <Button size="small" type="link" danger onClick={() => removeManualRow(row.id)}>
                      删除
                    </Button>
                  </div>
                  <div className="dataset-edit-grid">
                    <TextArea
                      placeholder="用户问题"
                      value={row.userQuestion}
                      onChange={(event) => updateManualRow(row.id, { userQuestion: event.target.value })}
                      autoSize={{ minRows: 3, maxRows: 5 }}
                    />
                    <TextArea
                      placeholder="标准答案"
                      value={row.standardAnswer}
                      onChange={(event) => updateManualRow(row.id, { standardAnswer: event.target.value })}
                      autoSize={{ minRows: 3, maxRows: 5 }}
                    />
                  </div>
                </div>
              ))}
            </div>
            <div className="dataset-manual-add-footer">
              <Button
                size="small"
                onClick={() => updateDraft({ manualRows: [...(draft.manualRows || []), createDraftRow()] })}
              >
                <PlusOutlined />
                添加用例
              </Button>
            </div>
          </div>
        </Modal>

        <Modal
          title="导入Excel"
          open={supplementModal === 'excel'}
          width={1080}
          destroyOnClose={false}
          okText="完成"
          cancelText="关闭"
          onOk={completeExcelSupplement}
          onCancel={closeSupplementModal}
        >
          <div className="dataset-create-section dataset-create-section--nested" style={{ marginBottom: 0 }}>
            <div className="dataset-create-section-head">
              <Button onClick={downloadExcelTemplate}>下载模板</Button>
            </div>
            <label
              className="dataset-excel-dropzone"
              onDragOver={(event) => {
                event.preventDefault();
              }}
              onDrop={(event) => {
                event.preventDefault();
                importExcelFile(event.dataTransfer.files?.[0]);
              }}
            >
              <input
                ref={excelInputRef}
                type="file"
                accept=".xlsx,.xls"
                style={{ display: 'none' }}
                onChange={handleExcelFile}
              />
              <UploadOutlined className="dataset-excel-upload-icon" />
              <div className="dataset-excel-drop-title">拖拽 Excel 到这里，或点击上传</div>
              <div className="dataset-excel-drop-desc">仅读取第一个工作表；第一列为用户问题，第二列为标准答案。</div>
            </label>
            {draft.excelTip ? <div className="dataset-import-tip">{draft.excelTip}</div> : null}
          </div>
          {draft.excelRows.length ? (
            <div
              className="dataset-create-section dataset-create-section--nested"
              style={{ marginTop: 14, marginBottom: 0 }}
            >
              <div className="dataset-create-section-head">
                <div>
                  <div className="dataset-create-section-title">导入预览</div>
                  <div className="dataset-create-section-desc">导入成功后，可以先确认解析出的问答对。</div>
                </div>
                <div className="dataset-selected-count">共 {draft.excelRows.length} 条</div>
              </div>
              <Table
                rowKey="id"
                pagination={false}
                size="small"
                scroll={{ y: 280 }}
                columns={excelPreviewColumns}
                dataSource={draft.excelRows}
              />
            </div>
          ) : null}
        </Modal>

        <Modal
          title="编辑用例"
          open={Boolean(editDraft)}
          width={920}
          destroyOnClose
          onCancel={() => {
            setEditDraft(null);
          }}
          onOk={saveEditCase}
          okText="保存"
          cancelText="取消"
        >
          {editDraft ? (
            <div className="dataset-edit-modal">
              <div className="dataset-edit-meta-grid">
                <div className="dataset-form-item">
                  <label>数据来源</label>
                  <Input value={SOURCE_LABELS[editDraft.source] || editDraft.source || '-'} disabled />
                </div>
                <div className="dataset-form-item">
                  <label>用例分布</label>
                  <Select
                    value={editDraft.type || 'positive'}
                    options={editDistributionOptions}
                    onChange={(value) => setEditDraft((prev) => ({ ...prev, type: value }))}
                  />
                </div>
              </div>
              <div className="dataset-edit-modal-grid">
                <div className="dataset-form-item">
                  <label>用户问题</label>
                  <TextArea
                    value={editDraft.userQuestion}
                    onChange={(event) => setEditDraft((prev) => ({ ...prev, userQuestion: event.target.value }))}
                    autoSize={false}
                    style={{ minHeight: 180, resize: 'vertical', overflow: 'auto' }}
                  />
                </div>
                <div className="dataset-form-item">
                  <label>标准答案</label>
                  <TextArea
                    value={editDraft.standardAnswer}
                    onChange={(event) => setEditDraft((prev) => ({ ...prev, standardAnswer: event.target.value }))}
                    autoSize={false}
                    style={{ minHeight: 180, resize: 'vertical', overflow: 'auto' }}
                  />
                </div>
              </div>
            </div>
          ) : null}
        </Modal>
      </div>
    </div>
  );
}
