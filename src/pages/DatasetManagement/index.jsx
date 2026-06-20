import React, { useEffect, useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import { PlusOutlined, SearchOutlined } from '@ant-design/icons';
import { Button, Empty, Input, message, Modal, Select, Space, Table, Tag } from 'antd';
import { useRouter } from '@ysf/ys-router';
import {
  addStoredDataset,
  getStoredDatasets,
  removeStoredDataset,
  subscribeStoredDatasets,
} from '../AiBuildAssistant/services/datasetStore';
import { fetchAllAgentList } from '../AiBuildAssistant/services/agentApi';
import {
  DISTRIBUTION_LABELS,
  createId,
  getAssociatedAgent,
  getCreationMethod,
  getNowLabel,
  getSingleTurn,
  getSourceSummary,
  SOURCE_LABELS,
} from './utils';
import { createDefaultDatasetCreateDraft, saveDatasetCreateDraft } from './createDraftStore';
import './index.less';

const APP_CATEGORY_OPTIONS = [
  { value: '0', label: '在线机器人' },
  { value: '2', label: '呼入机器人', disabled: true },
  { value: '1', label: '智能质检', disabled: true },
  { value: '3', label: 'AI 私域', disabled: true },
];

function getAgentDisplayName(agent = {}) {
  return agent.appName || agent.name || agent.agentName || agent.appId || '未选择 Agent';
}

export default function DatasetManagement() {
  const { navigate, routesMap } = useRouter();
  const [datasets, setDatasets] = useState(() => getStoredDatasets());
  const [keyword, setKeyword] = useState('');
  const [activeDataset, setActiveDataset] = useState(null);
  const [createVisible, setCreateVisible] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [draftDesc, setDraftDesc] = useState('');
  const [createAgentGroups, setCreateAgentGroups] = useState([]);
  const [loadingCreateAgents, setLoadingCreateAgents] = useState(false);
  const [draftBizType, setDraftBizType] = useState('0');
  const [draftAgentId, setDraftAgentId] = useState('');
  const [copyDataset, setCopyDataset] = useState(null);
  const [copyName, setCopyName] = useState('');
  const [copyDesc, setCopyDesc] = useState('');
  const [copyNameError, setCopyNameError] = useState('');

  useEffect(() => {
    return subscribeStoredDatasets(setDatasets);
  }, []);

  const filteredDatasets = useMemo(() => {
    const normalizedKeyword = keyword.trim().toLowerCase();
    if (!normalizedKeyword) return datasets;
    return datasets.filter((item) =>
      String(item.name || '')
        .toLowerCase()
        .includes(normalizedKeyword),
    );
  }, [datasets, keyword]);

  const datasetStats = useMemo(() => {
    const caseCount = datasets.reduce((sum, item) => sum + (Array.isArray(item.cases) ? item.cases.length : 0), 0);
    const agentCount = new Set(
      datasets
        .filter((item) => getCreationMethod(item) === 'auto_testing')
        .map((item) => item.appId || item.agentName)
        .filter(Boolean),
    ).size;
    return { caseCount, agentCount };
  }, [datasets]);

  const selectedCreateGroup = useMemo(() => {
    if (!createAgentGroups.length) return null;
    return createAgentGroups.find((item) => String(item.bizType) === String(draftBizType)) || createAgentGroups[0];
  }, [createAgentGroups, draftBizType]);

  const createAgentOptions = useMemo(
    () =>
      (selectedCreateGroup?.list || []).map((agent) => ({
        value: String(agent.appId),
        label: getAgentDisplayName(agent),
      })),
    [selectedCreateGroup],
  );

  const loadCreateAgentGroups = async () => {
    setLoadingCreateAgents(true);
    try {
      const { groups } = await fetchAllAgentList();
      setCreateAgentGroups(groups);
      const onlineGroup = groups.find((item) => String(item.bizType) === '0') || groups[0] || null;
      const firstAgent = onlineGroup?.list?.[0] || null;
      setDraftBizType(String(onlineGroup?.bizType ?? '0'));
      setDraftAgentId(firstAgent?.appId ? String(firstAgent.appId) : '');
    } catch (_error) {
      setCreateAgentGroups([]);
      setDraftBizType('0');
      setDraftAgentId('');
      message.warning('Agent 列表读取失败，请稍后重试');
    } finally {
      setLoadingCreateAgents(false);
    }
  };

  const openCreateModal = () => {
    setDraftName('');
    setDraftDesc('');
    setDraftBizType('0');
    setDraftAgentId('');
    setCreateVisible(true);
    loadCreateAgentGroups();
  };

  const closeCreateModal = () => {
    setCreateVisible(false);
    setDraftName('');
    setDraftDesc('');
    setDraftBizType('0');
    setDraftAgentId('');
  };

  const goToCreatePage = () => {
    const normalizedName = draftName.trim();
    if (!normalizedName) {
      Modal.warning({
        title: '请完善数据集信息',
        content: '新增数据集时，需要先填写测试集名称。',
      });
      return;
    }
    if (!draftBizType || !draftAgentId) {
      Modal.warning({
        title: '请完善 Agent 信息',
        content: '新增测试集时，需要先选择应用分类和三方 Agent。',
      });
      return;
    }

    saveDatasetCreateDraft(
      createDefaultDatasetCreateDraft({
        name: normalizedName,
        description: draftDesc.trim(),
        sourceType: 'rebuild',
        rebuildStage: 'configure',
        selectedBizType: String(draftBizType),
        selectedAgentId: String(draftAgentId),
        lockAgentSelection: true,
      }),
    );
    closeCreateModal();
    navigate(routesMap.datasetManagementCreate?.path || '/evaluation-center/dataset-management/create');
  };

  const handleDelete = (dataset) => {
    Modal.confirm({
      title: '删除数据集',
      content: `确认删除“${dataset.name}”吗？删除后自动测试与调优页面也将不再展示该数据集。`,
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => removeStoredDataset(dataset.id),
    });
  };

  const sanitizeFileName = (value) =>
    String(value || '测试集')
      .trim()
      .replace(/[\\/:*?"<>|]/g, '_')
      .slice(0, 60) || '测试集';

  const handleExportDataset = (dataset) => {
    const rows = (Array.isArray(dataset.cases) ? dataset.cases : []).map((caseItem) => {
      const turn = getSingleTurn(caseItem);
      return [
        turn.userQuestion || '',
        turn.standardAnswer || '',
        SOURCE_LABELS[caseItem.source] || caseItem.source || '',
        DISTRIBUTION_LABELS[caseItem.type] || caseItem.type || '',
      ];
    });
    const worksheet = XLSX.utils.aoa_to_sheet([['用户问题', '标准答案', '数据来源', '用例分布'], ...rows]);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, '测试集');
    XLSX.writeFile(workbook, `${sanitizeFileName(dataset.name)}-测试集.xlsx`);
  };

  const openCopyModal = (dataset) => {
    setCopyDataset(dataset);
    setCopyName(dataset.name || '');
    setCopyDesc(dataset.description || '');
    setCopyNameError('');
  };

  const closeCopyModal = () => {
    setCopyDataset(null);
    setCopyName('');
    setCopyDesc('');
    setCopyNameError('');
  };

  const handleCopyDataset = () => {
    if (!copyDataset) return;
    const normalizedName = copyName.trim();
    if (!normalizedName) {
      setCopyNameError('请输入测试集名称');
      return;
    }
    const duplicated = datasets.some((item) => String(item.name || '').trim() === normalizedName);
    if (duplicated) {
      setCopyNameError('测试集名称重复，请调整');
      return;
    }
    const copiedCases = (Array.isArray(copyDataset.cases) ? copyDataset.cases : []).map((caseItem) => ({
      ...caseItem,
      id: createId('copy-case'),
      originId: createId('copy-origin'),
      turns: Array.isArray(caseItem.turns) ? caseItem.turns.map((turn) => ({ ...turn })) : [getSingleTurn(caseItem)],
    }));
    addStoredDataset({
      ...copyDataset,
      id: createId('copy-dataset'),
      name: normalizedName,
      description: copyDesc.trim(),
      cases: copiedCases,
      createdAt: getNowLabel(),
      updatedAt: '',
    });
    message.success('复制成功');
    closeCopyModal();
  };

  const goToEditPage = (dataset) => {
    const normalizedCases = (Array.isArray(dataset.cases) ? dataset.cases : []).map((caseItem, index) => ({
      ...caseItem,
      id: caseItem.id || `edit-case-${dataset.id}-${index}`,
      originId: caseItem.originId || caseItem.id || `edit-origin-${dataset.id}-${index}`,
      source: caseItem.source || 'manual',
      type: caseItem.type || 'positive',
      turns: Array.isArray(caseItem.turns) ? caseItem.turns : [getSingleTurn(caseItem)],
    }));
    saveDatasetCreateDraft(
      createDefaultDatasetCreateDraft({
        name: dataset.name || '',
        description: dataset.description || '',
        sourceType: 'rebuild',
        rebuildStage: 'preview',
        editingDatasetId: dataset.id,
        originalCreatedAt: dataset.createdAt || '',
        selectedBizType: dataset.bizType !== undefined && dataset.bizType !== null ? String(dataset.bizType) : '',
        selectedAgentId: dataset.appId ? String(dataset.appId) : '',
        lockAgentSelection: true,
        initialCases: normalizedCases,
        manualRows: [],
        excelRows: [],
      }),
    );
    navigate(routesMap.datasetManagementCreate?.path || '/evaluation-center/dataset-management/create');
  };

  const columns = [
    {
      title: '测试集名称',
      dataIndex: 'name',
      width: 260,
      render: (text, record) => (
        <div>
          <div className="dataset-name">{text}</div>
          <div className="dataset-meta">{record.description || '暂无描述'}</div>
        </div>
      ),
    },
    {
      title: '关联Agent',
      width: 160,
      render: (_, record) => <span>{getAssociatedAgent(record)}</span>,
    },
    {
      title: '用例数',
      width: 96,
      render: (_, record) => (
        <span className="dataset-count">{Array.isArray(record.cases) ? record.cases.length : 0}</span>
      ),
    },
    {
      title: '数据来源',
      render: (_, record) => (
        <Space size={[6, 6]} wrap>
          {getSourceSummary(record.cases).map((item) => (
            <Tag key={item.key}>
              {item.label} {item.count}
            </Tag>
          ))}
        </Space>
      ),
    },
    {
      title: '创建时间',
      dataIndex: 'createdAt',
      width: 130,
    },
    {
      title: '操作',
      width: 250,
      render: (_, record) => (
        <Space size={2} className="dataset-action-links">
          <Button type="link" size="small" onClick={() => setActiveDataset(record)}>
            查看
          </Button>
          <Button type="link" size="small" onClick={() => goToEditPage(record)}>
            编辑
          </Button>
          <Button type="link" size="small" onClick={() => openCopyModal(record)}>
            复制
          </Button>
          <Button type="link" size="small" onClick={() => handleExportDataset(record)}>
            导出
          </Button>
          <Button type="link" size="small" danger onClick={() => handleDelete(record)}>
            删除
          </Button>
        </Space>
      ),
    },
  ];

  return (
    <div className="dataset-page">
      <div className="dataset-page-header">
        <div>
          <div className="dataset-title">测试集管理</div>
        </div>
        <div className="dataset-header-actions">
          <Input
            allowClear
            prefix={<SearchOutlined />}
            placeholder="输入测试集名称进行搜索"
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            className="dataset-search"
          />
          <Button type="primary" icon={<PlusOutlined />} onClick={openCreateModal}>
            新增数据集
          </Button>
        </div>
      </div>

      <div className="dataset-stat-row">
        <div className="dataset-stat">
          <span>测试集</span>
          <strong>{datasets.length}</strong>
        </div>
        <div className="dataset-stat">
          <span>测试集用例</span>
          <strong>{datasetStats.caseCount}</strong>
        </div>
        <div className="dataset-stat">
          <span>关联 Agent</span>
          <strong>{datasetStats.agentCount}</strong>
        </div>
      </div>

      <div className="dataset-table-wrap">
        {datasets.length === 0 ? (
          <Empty description="暂无测试集，可通过右上角新增数据集创建" image={Empty.PRESENTED_IMAGE_SIMPLE}>
            <Button type="primary" onClick={openCreateModal}>
              新增数据集
            </Button>
          </Empty>
        ) : (
          <Table
            rowKey="id"
            columns={columns}
            dataSource={filteredDatasets}
            pagination={{ pageSize: 8, showSizeChanger: false }}
          />
        )}
      </div>

      <Modal
        title="新增数据集"
        open={createVisible}
        width={640}
        destroyOnClose={false}
        okText="下一步"
        cancelText="取消"
        onOk={goToCreatePage}
        onCancel={closeCreateModal}
      >
        <div className="dataset-create-basic">
          <div className="dataset-form-item">
            <label>
              <span className="dataset-required">*</span>
              数据集名称
            </label>
            <Input
              placeholder="请输入数据集名称"
              value={draftName}
              onChange={(event) => setDraftName(event.target.value)}
            />
          </div>

          <div className="dataset-form-item">
            <label>数据集描述</label>
            <Input.TextArea
              placeholder="请输入数据集描述"
              value={draftDesc}
              onChange={(event) => setDraftDesc(event.target.value)}
              autoSize={{ minRows: 3, maxRows: 6 }}
            />
          </div>

          <div className="dataset-agent-grid" style={{ gridTemplateColumns: '1fr 1fr' }}>
            <div className="dataset-form-item">
              <label>
                <span className="dataset-required">*</span>
                应用分类
              </label>
              <Select
                value={draftBizType || undefined}
                placeholder="请选择应用分类"
                loading={loadingCreateAgents}
                disabled={loadingCreateAgents || !createAgentGroups.length}
                options={APP_CATEGORY_OPTIONS}
                onChange={(value) => {
                  const nextGroup = createAgentGroups.find((item) => String(item.bizType) === String(value));
                  const nextAgent = nextGroup?.list?.[0] || null;
                  setDraftBizType(String(value));
                  setDraftAgentId(nextAgent?.appId ? String(nextAgent.appId) : '');
                }}
              />
            </div>
            <div className="dataset-form-item">
              <label>
                <span className="dataset-required">*</span>
                选择 Agent
              </label>
              <Select
                value={draftAgentId || undefined}
                placeholder={
                  loadingCreateAgents ? '加载中...' : createAgentOptions.length ? '请选择 Agent' : '暂无可选 Agent'
                }
                loading={loadingCreateAgents}
                disabled={loadingCreateAgents || !createAgentOptions.length}
                showSearch
                optionFilterProp="label"
                options={createAgentOptions}
                onChange={(value) => setDraftAgentId(String(value))}
              />
            </div>
          </div>
        </div>
      </Modal>

      <Modal
        title="复制测试集"
        open={Boolean(copyDataset)}
        width={640}
        destroyOnClose={false}
        okText="确认复制"
        cancelText="取消"
        onOk={handleCopyDataset}
        onCancel={closeCopyModal}
      >
        <div className="dataset-create-basic">
          <div className="dataset-form-item">
            <label>
              <span className="dataset-required">*</span>
              测试集名称
            </label>
            <Input
              status={copyNameError ? 'error' : ''}
              placeholder="请输入测试集名称"
              value={copyName}
              onChange={(event) => {
                setCopyName(event.target.value);
                if (copyNameError) setCopyNameError('');
              }}
            />
            {copyNameError ? <div className="dataset-form-error">{copyNameError}</div> : null}
          </div>

          <div className="dataset-form-item">
            <label>测试集描述</label>
            <Input.TextArea
              placeholder="请输入测试集描述"
              value={copyDesc}
              onChange={(event) => setCopyDesc(event.target.value)}
              autoSize={{ minRows: 3, maxRows: 6 }}
            />
          </div>
        </div>
      </Modal>

      <Modal
        title={activeDataset?.name || '测试集详情'}
        open={Boolean(activeDataset)}
        width={1040}
        className="dataset-detail-modal"
        bodyStyle={{ height: '64vh', padding: 12, display: 'flex', flexDirection: 'column' }}
        footer={<Button onClick={() => setActiveDataset(null)}>关闭</Button>}
        onCancel={() => setActiveDataset(null)}
      >
        <div className="dataset-detail-modal-table">
          <Table
            rowKey={(record) => {
              const turn = getSingleTurn(record);
              return (
                record.id ||
                record.originId ||
                `${activeDataset?.id || 'dataset'}-${record.source || 'source'}-${record.type || 'type'}-${
                  turn.userQuestion || turn.standardAnswer || 'case'
                }`
              );
            }}
            size="small"
            dataSource={activeDataset?.cases || []}
            pagination={{ pageSize: 8, showSizeChanger: false, showTotal: (total) => `共 ${total} 条` }}
            scroll={{ x: 920, y: 'calc(64vh - 128px)' }}
            columns={[
              {
                title: '用户问题',
                width: 320,
                render: (_, record) => (
                  <div style={{ whiteSpace: 'pre-wrap' }}>{getSingleTurn(record).userQuestion || '-'}</div>
                ),
              },
              {
                title: '标准答案',
                width: 380,
                render: (_, record) => (
                  <div style={{ whiteSpace: 'pre-wrap' }}>{getSingleTurn(record).standardAnswer || '-'}</div>
                ),
              },
              {
                title: '用例分布',
                width: 120,
                render: (_, record) => <Tag color="blue">{DISTRIBUTION_LABELS[record.type] || record.type || '-'}</Tag>,
              },
              {
                title: '数据来源',
                width: 120,
                render: (_, record) => <Tag>{SOURCE_LABELS[record.source] || record.source || '-'}</Tag>,
              },
            ]}
          />
        </div>
      </Modal>
    </div>
  );
}
