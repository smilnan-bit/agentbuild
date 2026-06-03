const WORKFLOW_NODE_TYPE = {
  start: 0,
  end: 1,
  tool: 3,
  reply: 5,
  condition: 6,
  llm: 7,
  dialogue: 8,
};

const EDGE_TYPE = {
  normal: 0,
  condition: 1,
};

const TOOL_PARAM_TYPE = {
  string: 1,
  number: 3,
};

const INPUT_PARAM_FILTER_DEFAULT = [
  {
    id: 1,
    name: 'BOT_USER_INPUT',
    type: TOOL_PARAM_TYPE.string,
    desc: '用户本轮对话输入内容',
    required: true,
    deep: 1,
  },
  {
    id: 2,
    name: 'HISTORY_CONTEXT',
    type: TOOL_PARAM_TYPE.string,
    desc: '用户本轮对话上下文内容',
    required: true,
    isDefault: true,
    deep: 1,
  },
];

const workflowSourceUrl = 'https://ys-test.netease.com/ai-agent/workflow/editNew?id=158910';

const nodeTypeNameMap = {
  start: '开始节点',
  dialogue: '对话节点',
  condition: '条件分支',
  tool: '工具节点',
  reply: '回复节点',
  end: '结束节点',
};

function parseJson(text) {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (_error) {
    return { code: -1, message: text };
  }
}

function getErrorMessage(data, path) {
  if (Number(data?.code) === 302) {
    return `企业工作流接口需要登录后使用：${path}`;
  }
  return data?.message || `企业工作流接口返回异常：${path}`;
}

async function requestAgent(path, { method = 'GET', params, data } = {}) {
  const query = new URLSearchParams();
  Object.entries(params || {}).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      query.set(key, String(value));
    }
  });
  const url = `/agent/api/${path}${query.toString() ? `?${query.toString()}` : ''}`;
  const response = await fetch(url, {
    method,
    headers: method === 'GET' ? undefined : { 'Content-Type': 'application/json;charset=utf-8' },
    body: method === 'GET' ? undefined : JSON.stringify(data || {}),
  });
  const text = await response.text();
  const result = parseJson(text);
  if (!response.ok || (result?.code !== undefined && Number(result.code) !== 200)) {
    const error = new Error(getErrorMessage(result, path));
    error.response = result;
    error.path = path;
    throw error;
  }
  return result;
}

function flattenNodes(nodes) {
  const list = [];
  const visit = (node, parentPath = []) => {
    list.push({
      ...node,
      path: parentPath,
    });
    (node.blocks || []).forEach((child) => visit(child, [...parentPath, node.id]));
  };
  nodes.forEach((node) => visit(node));
  return list;
}

function getNodeType(type) {
  return WORKFLOW_NODE_TYPE[type] ?? WORKFLOW_NODE_TYPE.dialogue;
}

function buildNodeData(node) {
  const title = node.data?.title || '未命名节点';
  const content = node.data?.content || '';
  if (node.type === 'start') {
    return {
      title,
      inputParam: INPUT_PARAM_FILTER_DEFAULT,
    };
  }
  if (node.type === 'condition') {
    const blocks = node.blocks || [];
    return {
      title,
      conditions: blocks.slice(0, -1).map((branch, index) => ({
        id: `condition_${node.id}_${index}`,
        portTitle: branch.data?.title || `优先级${index + 1}`,
        relation: 0,
        params: [
          {
            valueType: 0,
            value: branch.data?.content || branch.data?.title || '',
            quoteCondition: 8,
          },
        ],
      })),
      lastPortTitle: blocks[blocks.length - 1]?.data?.title || `优先级${blocks.length || 1}`,
      aiBuildRemark: content,
    };
  }
  if (node.type === 'tool') {
    return {
      title,
      toolName: title,
      toolDesc: content,
      inputParam: [
        { name: 'orderId', type: TOOL_PARAM_TYPE.string, desc: '订单号', required: false },
        { name: 'userInput', type: TOOL_PARAM_TYPE.string, desc: '用户本轮输入', required: false },
      ],
      outputParam: [{ name: 'result', type: TOOL_PARAM_TYPE.string, desc: '工具调用结果' }],
    };
  }
  if (node.type === 'reply') {
    return {
      title,
      type: 0,
      content: content || title,
      cardOutputStyle: 0,
    };
  }
  if (node.type === 'end') {
    return {
      title,
      returnType: 1,
      content: content || '流程结束',
    };
  }
  return {
    title,
    content: content || title,
    type: 0,
    outputParam: [{ name: 'USER_RESPONSE', type: TOOL_PARAM_TYPE.string, desc: '用户回复内容' }],
  };
}

function buildCanvas(nodes) {
  const flatNodes = flattenNodes(nodes).filter((node) => node.type !== 'block');
  const positions = {
    start_1: { x: 120, y: 280 },
    dialogue_locate: { x: 540, y: 280 },
    condition_scene: { x: 960, y: 280 },
    tool_calc_diff: { x: 1380, y: 120 },
    condition_amount: { x: 1800, y: 120 },
    dialogue_guide_apply: { x: 2220, y: 40 },
    dialogue_explain: { x: 2220, y: 220 },
    dialogue_explain_flow: { x: 1380, y: 460 },
    reply_guide: { x: 1800, y: 460 },
    dialogue_other: { x: 2640, y: 280 },
    end_1: { x: 3060, y: 280 },
  };
  const canvasNodes = flatNodes.map((node, index) => ({
    id: node.id,
    type: getNodeType(node.type),
    meta: {
      type: getNodeType(node.type),
      isNodeEnd: node.type === 'end',
      position: positions[node.id] || { x: 120 + index * 420, y: 280 },
    },
    data: buildNodeData(node),
  }));
  const edgeDefs = [
    ['start_1', 'dialogue_locate'],
    ['dialogue_locate', 'condition_scene'],
    ['condition_scene', 'tool_calc_diff', 'condition_condition_scene_0'],
    ['condition_scene', 'dialogue_explain_flow', 'condition-else'],
    ['tool_calc_diff', 'condition_amount'],
    ['condition_amount', 'dialogue_guide_apply', 'condition_condition_amount_0'],
    ['condition_amount', 'dialogue_explain', 'condition-else'],
    ['dialogue_guide_apply', 'dialogue_other'],
    ['dialogue_explain', 'dialogue_other'],
    ['dialogue_explain_flow', 'reply_guide'],
    ['reply_guide', 'dialogue_other'],
    ['dialogue_other', 'end_1'],
  ];
  const canvasEdges = edgeDefs.map(([sourceNodeID, targetNodeID, sourcePortID]) => ({
    sourceNodeID,
    targetNodeID,
    sourcePortID,
  }));

  return {
    nodes: canvasNodes,
    edges: canvasEdges,
  };
}

function buildBackendData(canvas) {
  const nodeMap = new Map(canvas.nodes.map((node) => [node.id, node]));
  const edges = canvas.edges.map((edge, index) => {
    const edgeId = `edge_${edge.sourceNodeID}_${edge.targetNodeID}`;
    const sourceNode = nodeMap.get(edge.sourceNodeID);
    const isCondition = sourceNode?.type === WORKFLOW_NODE_TYPE.condition;
    const conditionIndex = isCondition
      ? sourceNode.data.conditions?.findIndex((item) => item.id === edge.sourcePortID)
      : -1;
    const isElse = isCondition && conditionIndex === -1;
    return {
      edgeId,
      edgeName: isCondition
        ? isElse
          ? sourceNode.data.lastPortTitle
          : sourceNode.data.conditions[conditionIndex].portTitle
        : edgeId,
      startNode: edge.sourceNodeID,
      endNode: edge.targetNodeID,
      edgeType: isCondition ? EDGE_TYPE.condition : EDGE_TYPE.normal,
      relationship:
        isCondition && !isElse
          ? JSON.stringify({
              params: sourceNode.data.conditions[conditionIndex].params,
              relation: sourceNode.data.conditions[conditionIndex].relation,
            })
          : '',
      index,
    };
  });
  const nodes = canvas.nodes.map((node) => {
    const { title, ...param } = node.data || {};
    return {
      nodeType: node.type,
      nodeName: title || '未命名节点',
      nodeId: node.id,
      action: JSON.stringify({ param }),
      edges: edges.filter((edge) => edge.startNode === node.id).map((edge) => ({ id: edge.edgeId })),
    };
  });
  return {
    canvas: JSON.stringify(canvas),
    nodes,
    edges: edges.map(({ index, ...edge }) => edge),
  };
}

export function buildWorkflowCanvasData(nodes) {
  const canvas = buildCanvas(nodes);
  return buildBackendData(canvas);
}

function renderNodeManual(nodes, depth = 0) {
  return nodes
    .map((node) => {
      const prefix = '  '.repeat(depth);
      const title = node.data?.title || '未命名节点';
      const content = node.data?.content || '';
      const typeName = nodeTypeNameMap[node.type] || '流程分支';
      const children = node.blocks?.length ? `\n${renderNodeManual(node.blocks, depth + 1)}` : '';
      return `${prefix}- ${typeName}：${title}${content ? `\n${prefix}  配置说明：${content}` : ''}${children}`;
    })
    .join('\n');
}

export function buildWorkflowGuideSkill({ previewData, nodes }) {
  const skillName = '换货重拍退差工作流配置指导 Skill';
  const skillDesc = '指导实施人员在 Agent 平台内配置换货重拍退差工作流，并与 Agent 关联。';
  const content = [
    `# ${skillName}`,
    '',
    `来源工作流：${workflowSourceUrl}`,
    '',
    '## 一、适用 Agent',
    '',
    '- Agent 名称：换货重拍退差助手',
    '- Agent 场景：客户换货后重新拍下商品，因价格差异需要退还差价',
    `- 建议模型：${previewData.rules.model}`,
    `- 温度参数：${previewData.rules.temperature}`,
    `- 上下文轮数：${previewData.rules.context} 轮`,
    '',
    '## 二、Skill 使用方式',
    '',
    '1. 在 Agent 平台进入 Skill 管理，上传本文内容对应的 Skill 文件包。',
    '2. 上传成功后，在目标 Agent 编排页的 Skill 区域添加该 Skill。',
    '3. 在提示词中明确要求：涉及换货重拍退差流程时，优先参考该 Skill 中的节点配置执行。',
    '4. 如果后续改为真实工作流方案，可将本文节点清单直接转为工作流画布配置。',
    '',
    '## 三、提示词配置',
    '',
    '### 角色定位',
    previewData.prompt.role,
    '',
    '### 技能范围',
    previewData.prompt.skills,
    '',
    '### 拒识限制',
    previewData.prompt.refusal,
    '',
    '## 四、工具配置',
    '',
    ...previewData.tools.map((tool) => `- ${tool.name}（${tool.type}）：${tool.desc}`),
    '',
    '## 五、工作流节点配置',
    '',
    renderNodeManual(nodes),
    '',
    '## 六、知识库关联',
    '',
    ...previewData.knowledge.map((item) => `- ${item.name}：${item.docCount} 篇文档`),
    '',
    '## 七、验收标准',
    '',
    '- 能识别已重拍退差、换货前咨询、金额异议三类主路径。',
    '- 能调用订单差价核算、退款操作、订单备注相关工具。',
    '- 对售前选购、活动规则、非售后类投诉执行拒识或转人工。',
    '- 发布前至少用 8 条黄金测试用例完成批量测评。',
    '',
  ].join('\n');
  return {
    skillName,
    skillDesc,
    fileName: '换货重拍退差工作流配置指导.skill.md',
    content,
  };
}

export function downloadWorkflowGuide(skillConfig) {
  const blob = new Blob([skillConfig.content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = skillConfig.fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export async function createEnterpriseWorkflow({ nodes, onStep }) {
  onStep?.('正在创建工作流基本信息');
  const baseResult = await requestAgent('workflow/save', {
    method: 'POST',
    data: {
      workflowName: '换货重拍退差工作流',
      workflowDesc: '由智能搭建助手自动生成，覆盖换货重拍退差、金额核对、异议处理与换货前咨询路径。',
    },
  });
  const workflowId = baseResult?.data?.workflowId;
  if (!workflowId) {
    throw new Error('工作流基本信息创建成功，但未返回 workflowId');
  }

  onStep?.('正在读取工作流版本信息');
  const detailResult = await requestAgent('workflow/detail', {
    params: { workflowId },
  });
  const version = detailResult?.data?.version ?? baseResult?.data?.version ?? 0;
  const canvasData = buildWorkflowCanvasData(nodes);

  onStep?.('正在保存工作流画布与节点配置');
  const saveResult = await requestAgent('workflow/canvas/save', {
    method: 'POST',
    data: {
      workflowId,
      version,
      ...canvasData,
    },
  });

  const releaseVersion = saveResult?.data?.version ?? version;
  onStep?.('正在发布工作流');
  await requestAgent('workflow/canvas/release', {
    method: 'POST',
    data: {
      workflowId,
      version: releaseVersion,
    },
  });

  return {
    workflowId,
    version: releaseVersion,
    workflowName: '换货重拍退差工作流',
    workflowDesc: '由智能搭建助手自动生成，覆盖换货重拍退差、金额核对、异议处理与换货前咨询路径。',
  };
}
