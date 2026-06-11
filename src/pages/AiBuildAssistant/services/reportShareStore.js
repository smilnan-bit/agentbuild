const SHARE_STORE_KEY = 'ai-build-report-share-store';
const SHARE_STORE_EVENT = 'ai-build-report-share-store-change';

function canUseStorage() {
  return typeof window !== 'undefined' && typeof window.localStorage !== 'undefined';
}

function clonePlainValue(value) {
  if (value === undefined || value === null) return value;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch (_error) {
    return value;
  }
}

function normalizeAnnotationsByRecordId(annotationsByRecordId = {}) {
  return Object.entries(annotationsByRecordId || {}).reduce((acc, [recordId, resultMap]) => {
    if (!recordId) return acc;
    acc[recordId] = Object.entries(resultMap || {}).reduce((resultAcc, [resultId, item]) => {
      if (!resultId || !item) return resultAcc;
      resultAcc[resultId] = {
        markStatus: item.markStatus || '待确认',
        remark: item.remark || '',
        updatedAt: Number(item.updatedAt || Date.now()),
      };
      return resultAcc;
    }, {});
    return acc;
  }, {});
}

function normalizeShareRecord(record = {}) {
  const report = clonePlainValue(record.report || record.snapshot || {});
  const recordId = String(record.recordId || report.id || record.id || '');
  const reportId = String(record.id || report.id || record.shareId || `share-${Date.now()}`);
  return {
    id: reportId,
    recordId,
    title: record.title || report.label || report.agentName || 'AI 排障与分析报告',
    agentId: String(record.agentId || report.agentId || ''),
    agentName: record.agentName || report.agentName || '未命名 Agent',
    password: String(record.password || record.inviteCode || ''),
    expiresAt: Number(record.expiresAt || Date.now() + 90 * 24 * 60 * 60 * 1000),
    createdAt: Number(record.createdAt || Date.now()),
    updatedAt: Number(record.updatedAt || record.createdAt || Date.now()),
    report,
  };
}

function normalizeShareStore(store = {}) {
  return {
    shares: Array.isArray(store.shares) ? store.shares.map(normalizeShareRecord) : [],
    annotationsByRecordId: normalizeAnnotationsByRecordId(store.annotationsByRecordId),
  };
}

export function getStoredShareStore() {
  if (!canUseStorage()) return normalizeShareStore();
  try {
    const raw = window.localStorage.getItem(SHARE_STORE_KEY);
    if (!raw) return normalizeShareStore();
    return normalizeShareStore(JSON.parse(raw));
  } catch (_error) {
    return normalizeShareStore();
  }
}

export function saveStoredShareStore(store) {
  const normalized = normalizeShareStore(store);
  if (canUseStorage()) {
    window.localStorage.setItem(SHARE_STORE_KEY, JSON.stringify(normalized));
    window.dispatchEvent(new CustomEvent(SHARE_STORE_EVENT, { detail: normalized }));
  }
  return normalized;
}

export function subscribeStoredShareStore(listener) {
  if (typeof window === 'undefined') return () => {};
  const handleChange = () => listener(getStoredShareStore());
  const handleCustomChange = (event) => listener(normalizeShareStore(event.detail || getStoredShareStore()));
  window.addEventListener('storage', handleChange);
  window.addEventListener(SHARE_STORE_EVENT, handleCustomChange);
  return () => {
    window.removeEventListener('storage', handleChange);
    window.removeEventListener(SHARE_STORE_EVENT, handleCustomChange);
  };
}

export function getSharedReportById(shareId) {
  if (!shareId) return null;
  return getStoredShareStore().shares.find((item) => item.id === shareId) || null;
}

export function upsertSharedReport(report) {
  const normalized = normalizeShareRecord(report);
  const store = getStoredShareStore();
  const nextShares = [normalized, ...store.shares.filter((item) => item.id !== normalized.id)];
  return saveStoredShareStore({
    ...store,
    shares: nextShares,
  });
}

export function updateSharedReportAnnotation(recordId, resultId, patch = {}) {
  if (!recordId || !resultId) return getStoredShareStore();
  const store = getStoredShareStore();
  const nextAnnotationsByRecordId = { ...store.annotationsByRecordId };
  const currentRecordAnnotations = { ...(nextAnnotationsByRecordId[recordId] || {}) };
  currentRecordAnnotations[resultId] = {
    markStatus: patch.markStatus || currentRecordAnnotations[resultId]?.markStatus || '待确认',
    remark: patch.remark !== undefined ? String(patch.remark) : currentRecordAnnotations[resultId]?.remark || '',
    updatedAt: Number(patch.updatedAt || Date.now()),
  };
  nextAnnotationsByRecordId[recordId] = currentRecordAnnotations;
  return saveStoredShareStore({
    ...store,
    annotationsByRecordId: nextAnnotationsByRecordId,
  });
}

export function removeSharedReport(shareId) {
  if (!shareId) return getStoredShareStore();
  const store = getStoredShareStore();
  return saveStoredShareStore({
    ...store,
    shares: store.shares.filter((item) => item.id !== shareId),
  });
}
