const DATASET_STORAGE_KEY = 'ai-build-golden-dataset-center';
const DATASET_CHANGE_EVENT = 'ai-build-golden-dataset-center-change';
const PENDING_REFERENCE_KEY = 'ai-build-pending-dataset-reference';
const HISTORY_CANDIDATE_STORAGE_KEY = 'ai-build-history-dataset-candidates';
const HISTORY_CANDIDATE_CHANGE_EVENT = 'ai-build-history-dataset-candidates-change';

function canUseStorage() {
  return typeof window !== 'undefined' && typeof window.localStorage !== 'undefined';
}

function normalizeDataset(dataset) {
  const sourceType =
    dataset?.sourceType ||
    (dataset?.appId || (dataset?.agentName && dataset.agentName !== '无' && dataset.agentName !== '未绑定 Agent')
      ? 'auto_testing'
      : 'manual');
  return {
    ...dataset,
    sourceType,
    description: dataset?.description || dataset?.datasetDesc || '',
    agentName: sourceType === 'auto_testing' ? dataset?.agentName || '未选择 Agent' : dataset?.agentName || '',
    cases: Array.isArray(dataset?.cases) ? dataset.cases : [],
  };
}

function isExperienceDataset(dataset) {
  return String(dataset?.id || '').startsWith('experience-dataset-');
}

export function getStoredDatasets() {
  if (!canUseStorage()) return [];
  try {
    const raw = window.localStorage.getItem(DATASET_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(normalizeDataset).filter((dataset) => !isExperienceDataset(dataset)) : [];
  } catch (_error) {
    return [];
  }
}

export function saveStoredDatasets(datasets) {
  const normalized = (Array.isArray(datasets) ? datasets : []).map(normalizeDataset);
  if (canUseStorage()) {
    window.localStorage.setItem(DATASET_STORAGE_KEY, JSON.stringify(normalized));
    window.dispatchEvent(new CustomEvent(DATASET_CHANGE_EVENT, { detail: normalized }));
  }
  return normalized;
}

export function addStoredDataset(dataset) {
  const normalized = normalizeDataset(dataset);
  const next = [normalized, ...getStoredDatasets().filter((item) => item.id !== normalized.id)];
  return saveStoredDatasets(next);
}

export function removeStoredDataset(datasetId) {
  return saveStoredDatasets(getStoredDatasets().filter((item) => item.id !== datasetId));
}

export function subscribeStoredDatasets(listener) {
  if (typeof window === 'undefined') return () => {};
  const handleChange = () => listener(getStoredDatasets());
  const handleCustomChange = (event) => listener(Array.isArray(event.detail) ? event.detail : getStoredDatasets());
  window.addEventListener('storage', handleChange);
  window.addEventListener(DATASET_CHANGE_EVENT, handleCustomChange);
  return () => {
    window.removeEventListener('storage', handleChange);
    window.removeEventListener(DATASET_CHANGE_EVENT, handleCustomChange);
  };
}

export function setPendingDatasetReference(datasetId) {
  if (canUseStorage()) {
    window.localStorage.setItem(PENDING_REFERENCE_KEY, datasetId || '');
  }
}

export function getPendingDatasetReference() {
  if (!canUseStorage()) return '';
  return window.localStorage.getItem(PENDING_REFERENCE_KEY) || '';
}

export function clearPendingDatasetReference() {
  if (canUseStorage()) {
    window.localStorage.removeItem(PENDING_REFERENCE_KEY);
  }
}

function normalizeHistoryCandidate(candidate) {
  return {
    id: String(candidate?.id || `${candidate?.sessionId || 'history'}-${candidate?.time || Date.now()}`),
    sessionId: String(candidate?.sessionId || ''),
    sessionTitle: candidate?.sessionTitle || '历史会话',
    customer: candidate?.customer || '访客',
    time: candidate?.time || '',
    question: candidate?.question || '',
    standardAnswer: candidate?.standardAnswer || '',
  };
}

export function getStoredHistoryCandidates() {
  if (!canUseStorage()) return [];
  try {
    const raw = window.localStorage.getItem(HISTORY_CANDIDATE_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(normalizeHistoryCandidate) : [];
  } catch (_error) {
    return [];
  }
}

export function saveStoredHistoryCandidates(candidates) {
  const normalized = (Array.isArray(candidates) ? candidates : [])
    .map(normalizeHistoryCandidate)
    .filter((item) => item.question && item.standardAnswer);
  if (canUseStorage()) {
    window.localStorage.setItem(HISTORY_CANDIDATE_STORAGE_KEY, JSON.stringify(normalized));
    window.dispatchEvent(new CustomEvent(HISTORY_CANDIDATE_CHANGE_EVENT, { detail: normalized }));
  }
  return normalized;
}

export function addStoredHistoryCandidates(candidates) {
  const candidateList = Array.isArray(candidates) ? candidates : [];
  const map = new Map(getStoredHistoryCandidates().map((item) => [item.id, item]));
  candidateList.map(normalizeHistoryCandidate).forEach((item) => {
    if (item.question && item.standardAnswer) {
      map.set(item.id, item);
    }
  });
  return saveStoredHistoryCandidates(Array.from(map.values()).slice(-120));
}

export function subscribeStoredHistoryCandidates(listener) {
  if (typeof window === 'undefined') return () => {};
  const handleChange = () => listener(getStoredHistoryCandidates());
  const handleCustomChange = (event) =>
    listener(Array.isArray(event.detail) ? event.detail : getStoredHistoryCandidates());
  window.addEventListener('storage', handleChange);
  window.addEventListener(HISTORY_CANDIDATE_CHANGE_EVENT, handleCustomChange);
  return () => {
    window.removeEventListener('storage', handleChange);
    window.removeEventListener(HISTORY_CANDIDATE_CHANGE_EVENT, handleCustomChange);
  };
}
