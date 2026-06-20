const CREATE_DRAFT_STORAGE_KEY = 'ai-build-dataset-create-draft';

function canUseStorage() {
  return typeof window !== 'undefined' && typeof window.sessionStorage !== 'undefined';
}

export function createDefaultDatasetCreateDraft(overrides = {}) {
  return {
    name: '',
    description: '',
    sourceType: 'rebuild',
    selectedBizType: '',
    selectedAgentId: '',
    lockAgentSelection: false,
    rebuildStage: 'configure',
    selectedSourceKeys: ['history', 'robot', 'robotFaq', 'prompt'],
    selectedRobotFaqRobotIds: [],
    selectedRobotFaqCategoryIds: [],
    buildRequirementText: '生成的用户问题字数要求在10个字以上，优先抽取一问一答的用例',
    historyRangeStart: '',
    historyRangeEnd: '',
    rebuildCandidateSourceKey: 'history',
    selectedCandidateIdsBySource: {
      history: [],
      robot: [],
    },
    manualRows: [],
    excelRows: [],
    historySupplementRows: [],
    excelTip: '',
    rebuildKeyword: '',
    selectedHistoryCandidateIds: [],
    editingDatasetId: '',
    originalCreatedAt: '',
    initialCases: [],
    ...overrides,
  };
}

export function getStoredDatasetCreateDraft() {
  if (!canUseStorage()) return null;
  try {
    const raw = window.sessionStorage.getItem(CREATE_DRAFT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_error) {
    return null;
  }
}

export function saveDatasetCreateDraft(draft) {
  const normalizedDraft = createDefaultDatasetCreateDraft(draft);
  if (canUseStorage()) {
    window.sessionStorage.setItem(CREATE_DRAFT_STORAGE_KEY, JSON.stringify(normalizedDraft));
  }
  return normalizedDraft;
}

export function clearDatasetCreateDraft() {
  if (canUseStorage()) {
    window.sessionStorage.removeItem(CREATE_DRAFT_STORAGE_KEY);
  }
}
