import React, { useEffect, useMemo, useState } from 'react';
import { DeleteOutlined, EditOutlined, EyeOutlined, PlusOutlined, SearchOutlined } from '@ant-design/icons';
import { Button, Empty, Input, Modal, Space, Table, Tag } from 'antd';
import { useRouter } from '@ysf/ys-router';
import {
  getStoredDatasets,
  removeStoredDataset,
  subscribeStoredDatasets,
} from '../AiBuildAssistant/services/datasetStore';
import {
  DISTRIBUTION_LABELS,
  getAssociatedAgent,
  getCreationMethod,
  getSingleTurn,
  getSourceSummary,
  SOURCE_LABELS,
} from './utils';
import { createDefaultDatasetCreateDraft, saveDatasetCreateDraft } from './createDraftStore';
import './index.less';

export default function DatasetManagement() {
  const { navigate, routesMap } = useRouter();
  const [datasets, setDatasets] = useState(() => getStoredDatasets());
  const [keyword, setKeyword] = useState('');
  const [activeDataset, setActiveDataset] = useState(null);
  const [createVisible, setCreateVisible] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [draftDesc, setDraftDesc] = useState('');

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

  const openCreateModal = () => {
    setDraftName('');
    setDraftDesc('');
    setCreateVisible(true);
  };

  const closeCreateModal = () => {
    setCreateVisible(false);
    setDraftName('');
    setDraftDesc('');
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

    saveDatasetCreateDraft(
      createDefaultDatasetCreateDraft({
        name: normalizedName,
        description: draftDesc.trim(),
        sourceType: 'rebuild',
        rebuildStage: 'configure',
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
      width: 210,
      render: (_, record) => (
        <Space>
          <Button size="small" icon={<EyeOutlined />} onClick={() => setActiveDataset(record)}>
            查看
          </Button>
          <Button size="small" icon={<EditOutlined />} onClick={() => goToEditPage(record)}>
            编辑
          </Button>
          <Button size="small" danger icon={<DeleteOutlined />} onClick={() => handleDelete(record)}>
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
        </div>
      </Modal>

      <Modal
        title={activeDataset?.name || '测试集详情'}
        open={Boolean(activeDataset)}
        width={960}
        footer={<Button onClick={() => setActiveDataset(null)}>关闭</Button>}
        onCancel={() => setActiveDataset(null)}
      >
        <Table
          rowKey={(record, index) => record.id || `${activeDataset?.id || 'dataset'}-${index}`}
          size="small"
          dataSource={activeDataset?.cases || []}
          pagination={{ pageSize: 8, showSizeChanger: false, showTotal: (total) => `共 ${total} 条` }}
          columns={[
            {
              title: '用户问题',
              render: (_, record) => (
                <div style={{ whiteSpace: 'pre-wrap' }}>{getSingleTurn(record).userQuestion || '-'}</div>
              ),
            },
            {
              title: '标准答案',
              render: (_, record) => (
                <div style={{ whiteSpace: 'pre-wrap' }}>{getSingleTurn(record).standardAnswer || '-'}</div>
              ),
            },
            {
              title: '用例分布',
              width: 140,
              render: (_, record) => <Tag color="blue">{DISTRIBUTION_LABELS[record.type] || record.type || '-'}</Tag>,
            },
            {
              title: '数据来源',
              width: 140,
              render: (_, record) => <Tag>{SOURCE_LABELS[record.source] || record.source || '-'}</Tag>,
            },
          ]}
        />
      </Modal>
    </div>
  );
}
