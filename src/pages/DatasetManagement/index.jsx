import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import { Button, Empty, Input, Modal, Radio, Space, Table, Tag } from 'antd';
import { DeleteOutlined, EyeOutlined, PlusOutlined, SearchOutlined, UploadOutlined } from '@ant-design/icons';
import {
  addStoredDataset,
  getStoredDatasets,
  removeStoredDataset,
  subscribeStoredDatasets,
} from '../AiBuildAssistant/services/datasetStore';
import './index.less';

const { TextArea } = Input;

const DISTRIBUTION_LABELS = {
  positive: '正向验证',
  adversarial: '拒识对抗',
  boundary: '边界测试',
  pathCoverage: '路径覆盖',
};

const SOURCE_LABELS = {
  manual: '手工添加',
  excel: 'Excel 表格导入',
  history: '历史会话勾选',
  prompt: '提示词与Agent信息',
};

const CREATION_METHOD_LABELS = {
  manual: '手工添加',
  excel: 'Excel 表格导入',
  auto_testing: '自动测试与调优',
};

const DATASET_SOURCE_OPTIONS = [
  {
    key: 'manual',
    label: '手工添加',
    desc: '逐条填写用户问题和标准答案，适合补充专项验证用例。',
  },
  {
    key: 'excel',
    label: '通过 Excel 表格导入',
    desc: '解析表格中的用户问题和标准答案，批量生成数据集。',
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
    id: createId(`${source}-case`),
    originId: item.id || createId(`${source}-origin`),
    source,
    type: 'positive',
    title:
      source === 'history'
        ? `${item.sessionTitle || '历史会话'} · FAQ ${index + 1}`
        : `${SOURCE_LABELS[source]} · FAQ ${index + 1}`,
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

export default function DatasetManagement() {
  const [datasets, setDatasets] = useState(() => getStoredDatasets());
  const [keyword, setKeyword] = useState('');
  const [activeDataset, setActiveDataset] = useState(null);
  const [createVisible, setCreateVisible] = useState(false);
  const [createSource, setCreateSource] = useState('manual');
  const [draftName, setDraftName] = useState('');
  const [draftDesc, setDraftDesc] = useState('');
  const [manualRows, setManualRows] = useState(() => [createDraftRow()]);
  const [excelRows, setExcelRows] = useState([]);
  const [excelTip, setExcelTip] = useState('');
  const excelInputRef = useRef(null);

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
    const caseCount = datasets.reduce((sum, item) => sum + item.cases.length, 0);
    const agentCount = new Set(
      datasets.filter((item) => getCreationMethod(item) === 'auto_testing').map((item) => item.appId || item.agentName),
    ).size;
    return { caseCount, agentCount };
  }, [datasets]);

  const resetCreateModal = () => {
    setDraftName('');
    setDraftDesc('');
    setManualRows([createDraftRow()]);
    setExcelRows([]);
    setExcelTip('');
    setCreateSource('manual');
  };

  const openCreateModal = () => {
    resetCreateModal();
    setCreateVisible(true);
  };

  const closeCreateModal = () => {
    setCreateVisible(false);
    resetCreateModal();
  };

  const updateManualRow = (rowId, patch) => {
    setManualRows((prev) => prev.map((item) => (item.id === rowId ? { ...item, ...patch } : item)));
  };

  const removeManualRow = (rowId) => {
    setManualRows((prev) => {
      const next = prev.filter((item) => item.id !== rowId);
      return next.length ? next : [createDraftRow()];
    });
  };

  const importExcelFile = async (file) => {
    if (!file) return;
    setExcelTip(`正在解析 ${file.name}...`);
    try {
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: 'array' });
      const rows = parseExcelPairs(workbook);
      setExcelRows(rows);
      setExcelTip(rows.length ? `已解析 ${rows.length} 条问答对` : '未识别到“用户问题”和“标准答案”列');
      if (!draftName.trim()) {
        setDraftName(file.name.replace(/\.(xlsx|xls)$/i, '') || 'Excel 导入数据集');
      }
    } catch (error) {
      setExcelRows([]);
      setExcelTip(error.message || 'Excel 解析失败');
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

  const getCreatePairs = () => {
    if (createSource === 'manual') {
      return manualRows
        .map((item) => ({
          id: item.id,
          userQuestion: item.userQuestion.trim(),
          standardAnswer: item.standardAnswer.trim(),
        }))
        .filter((item) => item.userQuestion && item.standardAnswer);
    }
    return excelRows;
  };

  const saveDataset = () => {
    if (!draftName.trim()) {
      Modal.warning({
        title: '请完善数据集信息',
        content: '新增数据集时，需要先填写数据集名称。',
      });
      return;
    }
    const pairs = getCreatePairs();
    if (!pairs.length) {
      Modal.warning({
        title: '无法创建数据集',
        content: '请至少补充一条包含“用户问题”和“标准答案”的用例。',
      });
      return;
    }
    const dataset = {
      id: createId('managed-dataset'),
      name: draftName.trim(),
      description: draftDesc.trim(),
      sourceType: createSource,
      appId: '',
      agentName: '',
      agentDesc: '',
      createdAt: getNowLabel(),
      cases: buildCasesFromPairs(pairs, createSource),
    };
    addStoredDataset(dataset);
    setActiveDataset(dataset);
    closeCreateModal();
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

  const columns = [
    {
      title: '数据集名称',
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
      title: '创建方式',
      dataIndex: 'sourceType',
      width: 150,
      render: (_, record) => <Tag color="blue">{getCreationMethodLabel(record)}</Tag>,
    },
    {
      title: '用例数',
      width: 96,
      render: (_, record) => <span className="dataset-count">{record.cases.length}</span>,
    },
    {
      title: '用例分布',
      render: (_, record) => (
        <Space size={[6, 6]} wrap>
          {getDistributionSummary(record.cases).map((item) => (
            <Tag key={item.key} color="blue">
              {item.label} {item.count}
            </Tag>
          ))}
        </Space>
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
      width: 130,
      render: (_, record) => (
        <Space>
          <Button size="small" icon={<EyeOutlined />} onClick={() => setActiveDataset(record)}>
            查看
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
          <span>已管理数据集</span>
          <strong>{datasets.length}</strong>
        </div>
        <div className="dataset-stat">
          <span>可引用用例</span>
          <strong>{datasetStats.caseCount}</strong>
        </div>
        <div className="dataset-stat">
          <span>关联 Agent</span>
          <strong>{datasetStats.agentCount}</strong>
        </div>
      </div>

      <div className="dataset-table-wrap">
        {datasets.length === 0 ? (
          <Empty description="暂无数据集，可通过右上角新增数据集创建" image={Empty.PRESENTED_IMAGE_SIMPLE}>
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
        width={960}
        okText="保存数据集"
        cancelText="取消"
        onOk={saveDataset}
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
            <TextArea
              placeholder="请输入数据集描述"
              value={draftDesc}
              onChange={(event) => setDraftDesc(event.target.value)}
              autoSize={{ minRows: 3, maxRows: 6 }}
            />
          </div>
        </div>

        <Radio.Group
          className="dataset-create-source"
          value={createSource}
          onChange={(event) => setCreateSource(event.target.value)}
        >
          {DATASET_SOURCE_OPTIONS.map((item) => (
            <Radio.Button key={item.key} value={item.key}>
              {item.label}
            </Radio.Button>
          ))}
        </Radio.Group>

        {createSource === 'manual' && (
          <div className="dataset-create-panel">
            <div className="dataset-create-panel-head">
              <span>逐条填写用户问题和标准答案</span>
              <Button size="small" onClick={() => setManualRows((prev) => [...prev, createDraftRow()])}>
                添加用例
              </Button>
            </div>
            <div className="dataset-edit-list">
              {manualRows.map((row, index) => (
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

        {createSource === 'excel' && (
          <div className="dataset-create-panel">
            <div className="dataset-create-panel-head">
              <div>
                <span>通过 Excel 表格导入问答对</span>
                <div className="dataset-create-panel-desc">表格第一行为字段名，从第二行开始每行生成一条测试用例。</div>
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
              <div className="dataset-excel-drop-desc">仅读取第一个工作表；第一列为用户问题，第二列为标准答案。</div>
            </label>
            <div className="dataset-import-tip">
              {excelTip || '表格需包含“用户问题/客户问题/question”和“标准答案/人工回复/answer”等列。'}
            </div>
            {excelRows.length > 0 && (
              <div className="dataset-preview-list">
                {excelRows.slice(0, 8).map((row, index) => (
                  <div className="dataset-preview-row" key={row.id}>
                    <strong>
                      {index + 1}. {row.userQuestion}
                    </strong>
                    <p>{row.standardAnswer}</p>
                  </div>
                ))}
                {excelRows.length > 8 && <div className="dataset-more-tip">还有 {excelRows.length - 8} 条未展示</div>}
              </div>
            )}
          </div>
        )}
      </Modal>

      <Modal
        title={activeDataset?.name || '数据集详情'}
        open={Boolean(activeDataset)}
        width={960}
        footer={<Button onClick={() => setActiveDataset(null)}>关闭</Button>}
        onCancel={() => setActiveDataset(null)}
      >
        <div className="dataset-detail-meta">
          <span>关联Agent：{getAssociatedAgent(activeDataset)}</span>
          <span>创建方式：{getCreationMethodLabel(activeDataset)}</span>
          <span>用例数：{activeDataset?.cases?.length || 0}</span>
          <span>创建时间：{activeDataset?.createdAt || '-'}</span>
        </div>
        <div className="dataset-detail-desc">{activeDataset?.description || '暂无描述'}</div>
        <div className="dataset-case-list">
          {(activeDataset?.cases || []).map((caseItem, index) => {
            const turn = getSingleTurn(caseItem);
            const sourceLabel = SOURCE_LABELS[caseItem.source];
            return (
              <div className="dataset-case" key={caseItem.id || `${activeDataset.id}-${index}`}>
                <div className="dataset-case-head">
                  <strong>{caseItem.title || `用例 ${index + 1}`}</strong>
                  <Space size={6}>
                    <Tag color="blue">{DISTRIBUTION_LABELS[caseItem.type] || caseItem.type}</Tag>
                    {sourceLabel && <Tag>{sourceLabel}</Tag>}
                  </Space>
                </div>
                <div className="dataset-case-grid">
                  <div>
                    <label>用户问题</label>
                    <p>{turn.userQuestion || '-'}</p>
                  </div>
                  <div>
                    <label>标准答案</label>
                    <p>{turn.standardAnswer || '-'}</p>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </Modal>
    </div>
  );
}
