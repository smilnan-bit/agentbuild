import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiOutlined,
  AppstoreAddOutlined,
  BranchesOutlined,
  CheckCircleOutlined,
  DatabaseOutlined,
  DragOutlined,
  FileExcelOutlined,
  PlayCircleOutlined,
  RobotOutlined,
  SendOutlined,
  TeamOutlined,
  UploadOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { Button, Input, Progress, Radio, Select, Table, Tabs, Tag, Upload, message } from 'antd';

const { TextArea } = Input;
const { TabPane } = Tabs;

const materialShortcuts = [
  '补充：客户常问订单物流、退款进度、退换货条件',
  '补充：已有订单查询 API 和售后单创建 API',
  '补充：复杂分支请隐藏为黑盒流程',
];

const testShortcuts = ['客户：我的订单为什么还没发货', '客户：我要退货，订单号是A1024', '客户：发票开错了怎么办'];

const workflowNodes = [
  { id: 'start', title: '入口识别', desc: '识别客户场景与必要参数', type: '开始', x: 28, y: 38 },
  { id: 'intent', title: '意图分类', desc: '售后/物流/发票/其他', type: '大模型', x: 235, y: 38 },
  { id: 'knowledge', title: '知识召回', desc: '政策、FAQ、流程资料', type: '知识库', x: 442, y: 38 },
  { id: 'tool', title: '工具核验', desc: '调用内置工具或 API', type: '工具', x: 132, y: 176 },
  { id: 'reply', title: '回复生成', desc: '输出可执行解决方案', type: '回复', x: 338, y: 176 },
  { id: 'handoff', title: '转人工判断', desc: '拒识、超时或高风险转人工', type: '结束', x: 235, y: 314 },
];

const blackboxNodes = [
  { id: 'bb1', title: '退换货资格校验', desc: '根据订单状态、签收时间、商品类型判断是否可退换' },
  { id: 'bb2', title: '订单/物流/售后 API 编排', desc: '后台串联订单查询、物流查询、售后单创建与备注回填' },
  { id: 'bb3', title: '策略决策与异常兜底', desc: '金额争议、超期、定制品等情况进入隐藏分支处理' },
  { id: 'bb4', title: '结果回填与对话续接', desc: '返回处理结果，必要时生成追问或转人工原因' },
];

const planSections = [
  {
    key: 'prompt',
    title: '提示词',
    icon: <RobotOutlined />,
    tag: '已生成',
    content: '定义 Agent 的角色、技能边界、拒识规则和处理步骤；对非本 Agent 能力范围的问题给出统一拒识口径。',
    items: [
      '角色：企业售后服务专家',
      '技能：订单定位、政策解释、工具核验、流程引导',
      '边界：营销活动和商品推荐转交对应 Agent',
    ],
  },
  {
    key: 'tools',
    title: '工具对接',
    icon: <ApiOutlined />,
    tag: '可选择',
    content: '默认勾选七鱼用户信息、会话信息、OCR 等内置工具；复杂业务可继续补充订单、物流、售后 API 工具。',
    items: [
      '内置工具：用户信息、会话信息、OCR',
      'API 工具：订单查询、退款申请、售后单创建',
      '工具描述用于模型选择工具',
    ],
  },
  {
    key: 'knowledge',
    title: '知识库',
    icon: <DatabaseOutlined />,
    tag: '待关联',
    content: '将上传材料、政策文档、FAQ 和历史优秀答案转为知识空间，并配置自动召回策略。',
    items: ['知识来源：文档、截图、流程图、FAQ', '召回策略：自动调用，Top 5', '高风险问题保留转人工兜底'],
  },
  {
    key: 'rules',
    title: '对话规则',
    icon: <TeamOutlined />,
    tag: '已规划',
    content: '保留多轮上下文，支持追问缺失参数；命中拒识、低置信度或流程异常时转人工。',
    items: ['上下文：8 轮', '模型温度：0.2 严谨模式', '缺参追问：最多 3 次'],
  },
];

const benchmarkRows = [
  {
    key: 1,
    userName: '用户A',
    question: '我想退货，订单昨天签收了',
    expected: '询问订单号并说明七天无理由退货条件',
    answer: '请提供订单号，我会先核验签收时间、商品类型和退货条件。',
    result: '通过',
  },
  {
    key: 2,
    userName: '用户B',
    question: '超过七天还能换货吗',
    expected: '解释超期规则，并引导质量问题举证',
    answer: '如果超过七天，普通原因通常不支持；如存在质量问题，可上传凭证后继续核验。',
    result: '部分通过',
  },
  {
    key: 3,
    userName: '用户C',
    question: '我的退款什么时候到账',
    expected: '调用售后单或订单接口查询退款进度',
    answer: '我会先查询售后单状态，请提供订单号或售后单号。',
    result: '通过',
  },
];

const tagClassMap = {
  通过: 'tag-success',
  部分通过: 'tag-warning',
  失败: 'tag-danger',
};

export default function ConversationalBuild({ initialMessage }) {
  const [messages, setMessages] = useState([
    {
      role: 'ai',
      text: '你好，我是搭建助手。请描述你想创建的 Agent 场景、目标客户、处理边界和期望效果；也可以直接上传文档、流程图、截图或 Benchmark。',
    },
  ]);
  const [chatInput, setChatInput] = useState('');
  const [materialInput, setMaterialInput] = useState('');
  const [fileList, setFileList] = useState([]);
  const [benchmarkReady, setBenchmarkReady] = useState(false);
  const [benchmarkName, setBenchmarkName] = useState('');
  const [workflowMode, setWorkflowMode] = useState('workflow');
  const [nodes, setNodes] = useState(workflowNodes);
  const [testInput, setTestInput] = useState('');
  const [testMessages, setTestMessages] = useState([
    { role: 'agent', text: '您好，我是新生成的售后 Agent，可以帮您查询订单、解释政策并发起流程。' },
  ]);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchProgress, setBatchProgress] = useState(0);
  const [batchDone, setBatchDone] = useState(false);
  const chatRef = useRef(null);
  const canvasRef = useRef(null);
  const dragRef = useRef(null);

  const collectedMaterials = useMemo(() => {
    const count =
      fileList.length + (materialInput.trim() ? 1 : 0) + messages.filter((item) => item.role === 'user').length;
    return Math.max(count, benchmarkReady ? count + 1 : count);
  }, [benchmarkReady, fileList.length, materialInput, messages]);

  useEffect(() => {
    if (initialMessage) {
      pushUserMessage(initialMessage);
    }
  }, []);

  useEffect(() => {
    if (chatRef.current) {
      chatRef.current.scrollTop = chatRef.current.scrollHeight;
    }
  }, [messages]);

  useEffect(() => {
    const handleMove = (event) => {
      const drag = dragRef.current;
      const canvas = canvasRef.current;
      if (!drag || !canvas) return;
      const rect = canvas.getBoundingClientRect();
      const nextX = Math.min(Math.max(event.clientX - rect.left - drag.offsetX, 8), rect.width - 172);
      const nextY = Math.min(Math.max(event.clientY - rect.top - drag.offsetY, 8), rect.height - 76);
      setNodes((prev) => prev.map((node) => (node.id === drag.id ? { ...node, x: nextX, y: nextY } : node)));
    };
    const handleUp = () => {
      dragRef.current = null;
    };
    window.addEventListener('mousemove', handleMove);
    window.addEventListener('mouseup', handleUp);
    return () => {
      window.removeEventListener('mousemove', handleMove);
      window.removeEventListener('mouseup', handleUp);
    };
  }, []);

  const runBatchTest = () => {
    setBatchRunning(true);
    setBatchDone(false);
    setBatchProgress(0);
    [18, 36, 52, 70, 86, 100].forEach((value, index) => {
      setTimeout(
        () => {
          setBatchProgress(value);
          if (value === 100) {
            setTimeout(() => {
              setBatchRunning(false);
              setBatchDone(true);
            }, 300);
          }
        },
        (index + 1) * 420,
      );
    });
  };

  const markBenchmarkReady = (name) => {
    setBenchmarkReady(true);
    setBenchmarkName(name);
    message.success(`已读取 Benchmark：${name}`);
    setMessages((prev) => [
      ...prev,
      {
        role: 'ai',
        text: `已读取 Benchmark「${name}」。我会按“用户名称 / 标准答案”生成批量测评任务，并在右侧标注准确性。`,
      },
    ]);
    runBatchTest();
  };

  const pushUserMessage = (text) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    setMessages((prev) => [
      ...prev,
      { role: 'user', text: trimmed },
      {
        role: 'ai',
        text: '收到，我已经把这部分需求纳入搭建方案：先明确 Agent 技能边界，再生成提示词、工具、知识库和流程。你可以继续补充材料，也可以在右侧切换 Workflow 或黑盒流程查看。',
      },
    ]);
  };

  const sendChat = () => {
    pushUserMessage(chatInput);
    setChatInput('');
  };

  const beforeMaterialUpload = (file) => {
    setFileList((prev) => [...prev, file]);
    setMessages((prev) => [
      ...prev,
      { role: 'user', text: `已上传材料：${file.name}` },
      { role: 'ai', text: '材料已纳入分析。我会从中抽取场景、流程、工具参数和知识库候选内容。' },
    ]);
    return false;
  };

  const beforeBenchmarkUpload = (file) => {
    markBenchmarkReady(file.name || '导入的 Excel 测试集');
    return false;
  };

  const handleNodeMouseDown = (event, node) => {
    if (workflowMode !== 'workflow') return;
    const rect = event.currentTarget.getBoundingClientRect();
    dragRef.current = {
      id: node.id,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
    };
  };

  const sendTestMessage = (text) => {
    const value = (text || testInput).trim();
    if (!value) return;
    setTestInput('');
    setTestMessages((prev) => [
      ...prev,
      { role: 'user', text: value },
      {
        role: 'agent',
        text:
          value.includes('退') || value.includes('订单')
            ? '我会先核验订单信息和售后政策。请提供订单号，我将继续判断是否满足退换货条件。'
            : '我已记录您的问题，会先检索知识库；如果需要查询账号或订单，我会继续调用对应工具。',
      },
    ]);
  };

  const renderWorkflowCanvas = () => {
    if (workflowMode === 'blackbox') {
      return (
        <div className="blackbox-flow">
          {blackboxNodes.map((node, index) => (
            <div className="blackbox-row" key={node.id}>
              <div className="blackbox-index">{index + 1}</div>
              <div>
                <div className="blackbox-title">{node.title}</div>
                <div className="blackbox-desc">{node.desc}</div>
              </div>
            </div>
          ))}
        </div>
      );
    }

    return (
      <div className="workflow-canvas" ref={canvasRef}>
        <svg className="workflow-lines">
          {nodes.slice(0, -1).map((node, index) => {
            const next = nodes[index + 1];
            return (
              <line key={`${node.id}-${next.id}`} x1={node.x + 82} y1={node.y + 34} x2={next.x + 82} y2={next.y + 34} />
            );
          })}
        </svg>
        {nodes.map((node) => (
          <div
            key={node.id}
            className="workflow-node"
            style={{ left: node.x, top: node.y }}
            onMouseDown={(event) => handleNodeMouseDown(event, node)}
          >
            <div className="workflow-node-top">
              <Tag color="blue">{node.type}</Tag>
              <DragOutlined />
            </div>
            <div className="workflow-node-title">{node.title}</div>
            <div className="workflow-node-desc">{node.desc}</div>
          </div>
        ))}
      </div>
    );
  };

  const benchmarkColumns = [
    { title: '用户名称', dataIndex: 'userName', width: 82 },
    { title: '用户问题', dataIndex: 'question' },
    { title: '标准答案', dataIndex: 'expected' },
    { title: 'Agent 回复', dataIndex: 'answer' },
    {
      title: '准确性',
      dataIndex: 'result',
      width: 90,
      render: (value) => <span className={`tag ${tagClassMap[value] || 'tag-gray'}`}>{value}</span>,
    },
  ];

  const renderPlanSection = (section) => (
    <div className="plan-block plan-block-tab">
      <div className="plan-block-head">
        <span className="plan-icon">{section.icon}</span>
        <span>{section.title}</span>
        <span className="tag tag-primary">{section.tag}</span>
      </div>
      <p>{section.content}</p>
      <ul>
        {section.items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );

  const renderFlowModeTab = () => (
    <div className="plan-block plan-block-tab flow-mode-tab">
      <div className="plan-block-head">
        <span className="plan-icon">
          <BranchesOutlined />
        </span>
        <span>流程搭建方式</span>
        <span className="tag tag-primary">{workflowMode === 'workflow' ? 'Workflow' : '黑盒流程'}</span>
      </div>
      <p>简单流程推荐 Workflow；退换货等复杂业务可使用隐藏在后台的黑盒流程。</p>
      <Radio.Group value={workflowMode} onChange={(event) => setWorkflowMode(event.target.value)}>
        <Radio.Button value="workflow">Workflow</Radio.Button>
        <Radio.Button value="blackbox">黑盒流程</Radio.Button>
      </Radio.Group>
      <ul>
        <li>Workflow：右侧画布支持拖拽编辑，可直接调整节点位置。</li>
        <li>黑盒流程：后台仍按 Workflow 编排，但前台只展示代码生成后的流程图。</li>
      </ul>
    </div>
  );

  return (
    <div className="build-workbench">
      <section className="build-chat-panel">
        <div className="panel-title">
          <RobotOutlined />
          <span>需求沟通</span>
          <Tag color="blue">{collectedMaterials} 项材料</Tag>
        </div>
        <Tabs defaultActiveKey="chat" className="workbench-tabs chat-workbench-tabs">
          <TabPane tab="需求对话" key="chat">
            <div className="build-chat-tab-body">
              <div className="chat-messages build-chat-messages" ref={chatRef}>
                {messages.map((item, index) => (
                  <div
                    key={`${item.role}-${index}`}
                    className={`chat-msg ${item.role === 'ai' ? 'ai' : 'user'} fade-in`}
                  >
                    <div className="chat-avatar">{item.role === 'ai' ? <RobotOutlined /> : <UserOutlined />}</div>
                    <div className="chat-bubble">{item.text}</div>
                  </div>
                ))}
              </div>
              <div className="chat-send-row">
                <Input
                  value={chatInput}
                  onChange={(event) => setChatInput(event.target.value)}
                  onPressEnter={sendChat}
                  placeholder="继续和搭建助手沟通需求..."
                />
                <Button type="primary" icon={<SendOutlined />} onClick={sendChat} disabled={!chatInput.trim()}>
                  发送
                </Button>
              </div>
            </div>
          </TabPane>
          <TabPane tab="材料上传" key="materials">
            <div className="material-box">
              <div className="material-input-row">
                <TextArea
                  value={materialInput}
                  onChange={(event) => setMaterialInput(event.target.value)}
                  placeholder="补充客户材料、流程说明、接口信息或截图含义..."
                  autoSize={{ minRows: 3, maxRows: 5 }}
                />
                <div className="material-actions">
                  {materialShortcuts.map((item) => (
                    <Button key={item} size="small" onClick={() => setMaterialInput(item)}>
                      {item.replace('补充：', '')}
                    </Button>
                  ))}
                </div>
              </div>
              <div className="upload-row">
                <Upload beforeUpload={beforeMaterialUpload} fileList={[]} multiple>
                  <Button icon={<UploadOutlined />}>上传文档/流程图/截图</Button>
                </Upload>
                <Upload beforeUpload={beforeBenchmarkUpload} fileList={[]} accept=".xlsx,.xls,.csv">
                  <Button icon={<FileExcelOutlined />}>导入 Benchmark</Button>
                </Upload>
                <Select
                  placeholder="从已有测试集挑选"
                  className="benchmark-select"
                  onChange={(value) => markBenchmarkReady(value)}
                  options={[
                    { label: '退换货标准测试集', value: '退换货标准测试集' },
                    { label: '物流查询高频测试集', value: '物流查询高频测试集' },
                    { label: '发票售后混合测试集', value: '发票售后混合测试集' },
                  ]}
                />
              </div>
              <div className="benchmark-template">Benchmark Excel 模板表头：用户名称、标准答案</div>
            </div>
          </TabPane>
        </Tabs>
      </section>

      <section className="build-plan-panel">
        <div className="panel-title">
          <AppstoreAddOutlined />
          <span>Agent 搭建方案</span>
          <Tag color="green">实时生成</Tag>
        </div>
        <Tabs defaultActiveKey="prompt" className="workbench-tabs plan-tabs">
          <TabPane tab="提示词" key="prompt">
            {renderPlanSection(planSections[0])}
          </TabPane>
          <TabPane tab="工具对接" key="tools">
            {renderPlanSection(planSections[1])}
          </TabPane>
          <TabPane tab="知识库" key="knowledge">
            {renderPlanSection(planSections[2])}
          </TabPane>
          <TabPane tab="流程搭建" key="flowMode">
            {renderFlowModeTab()}
          </TabPane>
          <TabPane tab="对话规则" key="rules">
            {renderPlanSection(planSections[3])}
          </TabPane>
        </Tabs>
        <div className="agent-summary">
          <div className="agent-summary-item">
            <span>Agent 名称</span>
            <strong>售后服务搭建助手生成版</strong>
          </div>
          <div className="agent-summary-item">
            <span>适用场景</span>
            <strong>售后、物流、发票与流程办理</strong>
          </div>
          <div className="agent-summary-item">
            <span>下一步</span>
            <strong>{benchmarkReady ? '已触发批量测评' : '等待 Benchmark 或单轮测试'}</strong>
          </div>
        </div>
      </section>

      <section className="build-preview-panel">
        <div className="panel-title">
          <BranchesOutlined />
          <span>流程与测评</span>
          <Tag color="blue">Tab 查看</Tag>
        </div>
        <Tabs defaultActiveKey="flow" className="workbench-tabs preview-workbench-tabs">
          <TabPane tab={workflowMode === 'workflow' ? 'Workflow 画布' : '黑盒流程图'} key="flow">
            <div className="preview-tab-header">
              <span>{workflowMode === 'workflow' ? '线上 Workflow 画布' : '黑盒流程图'}</span>
              <Tag color={workflowMode === 'workflow' ? 'blue' : 'purple'}>
                {workflowMode === 'workflow' ? '可拖拽编辑' : '代码生成'}
              </Tag>
            </div>
            {renderWorkflowCanvas()}
          </TabPane>
          <TabPane tab="单轮测试" key="singleTest">
            <div className="test-panel compact-test-panel">
              <div className="test-shortcuts">
                {testShortcuts.map((item) => (
                  <Button key={item} size="small" onClick={() => sendTestMessage(item)}>
                    {item}
                  </Button>
                ))}
              </div>
              <div className="test-chat">
                {testMessages.slice(-4).map((item, index) => (
                  <div key={`${item.role}-${index}`} className={`test-message ${item.role}`}>
                    {item.text}
                  </div>
                ))}
              </div>
              <div className="test-input-row">
                <Input
                  value={testInput}
                  onChange={(event) => setTestInput(event.target.value)}
                  onPressEnter={() => sendTestMessage()}
                  placeholder="输入单轮测试问题..."
                />
                <Button type="primary" onClick={() => sendTestMessage()}>
                  测试
                </Button>
              </div>
            </div>
          </TabPane>
          <TabPane tab="批量测评" key="batchTest">
            <div className="batch-box">
              <div className="batch-head">
                <span>
                  <CheckCircleOutlined /> 批量测评
                </span>
                {!benchmarkReady && <Tag>等待 Benchmark</Tag>}
                {benchmarkReady && <Tag color="green">{benchmarkName}</Tag>}
              </div>
              {benchmarkReady ? (
                <>
                  <Progress
                    percent={batchRunning || batchDone ? batchProgress : 0}
                    size="small"
                    status={batchDone ? 'success' : 'active'}
                  />
                  {batchDone && (
                    <div className="batch-metrics">
                      <div>
                        <strong>83.3%</strong>
                        <span>准确率</span>
                      </div>
                      <div>
                        <strong>2/3</strong>
                        <span>通过</span>
                      </div>
                      <div>
                        <strong>1</strong>
                        <span>需优化</span>
                      </div>
                    </div>
                  )}
                  <Table
                    size="small"
                    pagination={false}
                    columns={benchmarkColumns}
                    dataSource={batchDone ? benchmarkRows : []}
                    locale={{ emptyText: batchRunning ? '正在测评...' : '测评完成后展示结果' }}
                  />
                </>
              ) : (
                <div className="batch-empty">上传 Excel 或选择已有测试集后，将自动启动批量测评。</div>
              )}
            </div>
          </TabPane>
        </Tabs>
      </section>
    </div>
  );
}
