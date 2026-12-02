/** 已确认的公共契约基线；内部使用，不增加包导出。 */
export const PUBLIC_FUNCTIONS = Object.freeze(['run', 'runArtifact', 'compile', 'compileSource', 'compileArtifact', 'check', 'evalWhen', 'isControlSignal']);
export const OPTION_KEYS = Object.freeze(['projectRoot', 'outDir', 'skillsRoot', 'skillCheck', 'remoteSkillHosts', 'trace', 'mermaid', 'fetch', 'signal', 'runId', 'dump']);

/** Keep only bounded, content-free size evidence from a Host failure. */
export function modelSizeDiagnostic(size, stage = size?.stage) {
  if (!size || !['adapter', 'host-turn', 'provider'].includes(size.source) ||
    !['prepared-task', 'http-request', 'codex-stdin', 'http-response', 'codex-event', 'codex-response', 'port-response', 'context-window'].includes(size.object) ||
    !['http', 'codex-cli', 'host-port'].includes(size.transport) ||
    ![size.actualBytes, size.limitBytes].every(value => value === null || Number.isSafeInteger(value) && value >= 0)) return;
  return { ...(typeof stage === 'string' && /^[a-z0-9-]{1,80}$/.test(stage) ? { stage } : {}),
    source: size.source, object: size.object, transport: size.transport, actualBytes: size.actualBytes, limitBytes: size.limitBytes };
}

export function authorDtoLimit(detail) {
  if (!detail || !['input', 'validated-stage', 'core-result', 'settlement-proof', 'task', 'prepared-task'].includes(detail.object) ||
      typeof detail.stage !== 'string' || !/^[a-z0-9-]{1,80}$/.test(detail.stage) ||
      !['members', 'depth', 'bytes'].includes(detail.unit) ||
      ![detail.actual, detail.limit].every(n => Number.isSafeInteger(n) && n >= 0)) return;
  const { object, stage, unit, actual, limit } = detail;
  return { object, stage, unit, actual, limit };
}

/** Project compiler diagnostics for Author and authorized MCP clients without local source locations. */
export function authorDiagnostic({ code, message, nodeId, repair, size, dtoLimit }) {
  const measured = modelSizeDiagnostic(size);
  const boundary = authorDtoLimit(dtoLimit);
  const view = { code, message, ...(typeof nodeId === 'string' ? { nodeId } : {}), ...(measured ? { size: measured } : {}),
    ...(boundary ? { dtoLimit: boundary } : {}) };
  if (!repair || (code !== 'FK_C060' && code !== 'FK_C061')) return view;
  const { edge, witness, ...detail } = repair;
  const last = Array.isArray(witness) ? witness.at(-1) : undefined;
  // The offending edge already carries the final step of this witness.
  if (edge && last && edge.from === last.from && edge.to === last.to &&
    edge.role === last.role && edge.optionPath === last.optionPath) {
    return { ...view, repair: { ...detail, edge, witnessPrefix: witness.slice(0, -1) } };
  }
  return { ...view, repair };
}
export const DSL_FIELDS = Object.freeze(Object.fromEntries(Object.entries({
  defineWorkflow: ['id', 'version', 'name', 'nodes', 'contract'],
  node: ['name', 'agent', 'skill', 'description', 'descriptionRefs', 'requiredSkills', 'output', 'inputs', 'retries', 'verify', 'overview', 'integrity', 'next'],
  action: ['name', 'action', 'reads', 'writes', 'effect', 'next', 'onError'],
  verification: ['name', 'verifier', 'onSuccess', 'onFailure'],
  parallel: ['name', 'branches', 'join', 'branchMode'],
  condition: ['name', 'branches'],
  loop: ['name', 'maxIterations', 'body', 'onSuccess', 'onMaxExceeded'],
  human: ['name', 'onApprove', 'onReject', 'onDecline', 'maxRevisions'],
  terminal: ['name', 'status'],
}).map(([key, fields]) => [key, Object.freeze(fields)])));
export const NODE_TYPES = Object.freeze({ node: 'agent', action: 'action', verification: 'verification', parallel: 'parallel', condition: 'condition', loop: 'loop', human: 'human', terminal: 'terminal' });
export const WORKFLOW_ID_MAX_LENGTH = 64;
export function isWorkflowId(value) {
  return typeof value === 'string' && value.length <= WORKFLOW_ID_MAX_LENGTH &&
    /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.exec(value)?.[0] === value;
}
export const WORKFLOW_NODE_NAME_MAX_LENGTH = 40;
export function isWorkflowNodeName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= WORKFLOW_NODE_NAME_MAX_LENGTH &&
    !/[\r\n\u2028\u2029'"`\\]/.test(name) && !name.includes('*/');
}
export const ERROR_CATALOG = Object.freeze({
  FK_C001: Object.freeze({ severity: 'error', reserved: false, message: "workflow id 不合法" }),
  FK_C002: Object.freeze({ severity: 'error', reserved: false, message: "version 非法" }),
  FK_C003: Object.freeze({ severity: 'error', reserved: false, message: "workflow name 非法" }),
  FK_C004: Object.freeze({ severity: 'error', reserved: false, message: "nodes 为空" }),
  FK_C005: Object.freeze({ severity: 'error', reserved: true, message: "nodes 超过 500" }),
  FK_C006: Object.freeze({ severity: 'error', reserved: false, message: "workflow 未知字段" }),
  FK_C007: Object.freeze({ severity: 'error', reserved: false, message: "非字面量 DSL / 不可擦除 TS" }),
  FK_C008: Object.freeze({ severity: 'error', reserved: false, message: "工作流输入输出契约不合法" }),
  FK_C010: Object.freeze({ severity: 'error', reserved: false, message: "node id 格式非法" }),
  FK_C011: Object.freeze({ severity: 'error', reserved: false, message: "node id 重复" }),
  FK_C012: Object.freeze({ severity: 'error', reserved: false, message: "node name 非法" }),
  FK_C013: Object.freeze({ severity: 'error', reserved: false, message: "node name 重复" }),
  FK_C014: Object.freeze({ severity: 'error', reserved: false, message: "type 与构造器不符" }),
  FK_C015: Object.freeze({ severity: 'error', reserved: false, message: "引用 id 不存在" }),
  FK_C016: Object.freeze({ severity: 'error', reserved: false, message: "缺后继" }),
  FK_C017: Object.freeze({ severity: 'error', reserved: false, message: "不可达节点" }),
  FK_C018: Object.freeze({ severity: 'error', reserved: false, message: "node 未知字段" }),
  FK_C019: Object.freeze({ severity: 'error', reserved: false, message: "inputs / writes 为 null 或非数组" }),
  FK_C020: Object.freeze({ severity: 'error', reserved: false, message: "parallel 分支数量非法" }),
  FK_C021: Object.freeze({ severity: 'error', reserved: false, message: "parallel 分支带 next" }),
  FK_C022: Object.freeze({ severity: 'error', reserved: false, message: "parallel 分支类型非法" }),
  FK_C023: Object.freeze({ severity: 'error', reserved: false, message: "join.strategy 非法" }),
  FK_C024: Object.freeze({ severity: 'error', reserved: false, message: "parallel 成员被其他节点引用" }),
  FK_C025: Object.freeze({ severity: 'error', reserved: false, message: "并行 verification 带后继" }),
  FK_C026: Object.freeze({ severity: 'error', reserved: false, message: "声明写入键冲突 / human id 与写入键冲突" }),
  FK_C030: Object.freeze({ severity: 'error', reserved: false, message: "condition 分支数量非法" }),
  FK_C031: Object.freeze({ severity: 'error', reserved: false, message: "缺 true 默认分支" }),
  FK_C032: Object.freeze({ severity: 'error', reserved: false, message: "when 语法错误，带列号" }),
  FK_C033: Object.freeze({ severity: 'error', reserved: false, message: "when 禁止结构" }),
  FK_C034: Object.freeze({ severity: 'error', reserved: false, message: "when 含换行 / 反斜杠" }),
  FK_C040: Object.freeze({ severity: 'error', reserved: false, message: "maxIterations 非 1–100 整数" }),
  FK_C041: Object.freeze({ severity: 'error', reserved: false, message: "loop body 入口不是 verification" }),
  FK_C042: Object.freeze({ severity: 'error', reserved: false, message: "loop 链未回归约定结构" }),
  FK_C043: Object.freeze({ severity: 'error', reserved: false, message: "loop 内 parallel" }),
  FK_C044: Object.freeze({ severity: 'error', reserved: false, message: "体外 action 后继落入 loop 内" }),
  FK_C045: Object.freeze({ severity: 'error', reserved: false, message: "修复链含 loop" }),
  FK_C046: Object.freeze({ severity: 'error', reserved: false, message: "修复链含 human" }),
  FK_C047: Object.freeze({ severity: 'error', reserved: false, message: "非法其他边指向 loop id" }),
  FK_C050: Object.freeze({ severity: 'error', reserved: false, message: "agent / skill 都缺" }),
  FK_C051: Object.freeze({ severity: 'error', reserved: false, message: "编译检查本地 Skill 缺失" }),
  FK_C052: Object.freeze({ severity: 'error', reserved: false, message: "Skill 路径 / URL 非法" }),
  FK_C053: Object.freeze({ severity: 'warning', reserved: false, message: "warning：已声明产出的输入键在该节点所有到达路径上均无人写入；全流程无人写入的键视为宿主初始 state，不警告" }),
  FK_C054: Object.freeze({ severity: 'error', reserved: false, message: "output 缺失 / 不是 type:object 字面量 schema" }),
  FK_C055: Object.freeze({ severity: 'error', reserved: false, message: "retries 非 0–10 整数" }),
  FK_C056: Object.freeze({ severity: 'error', reserved: false, message: "inputs / writes 空项或重复" }),
  FK_C057: Object.freeze({ severity: 'error', reserved: false, message: "远程主机未放行" }),
  FK_C058: Object.freeze({ severity: 'error', reserved: false, message: "integrity 格式 / 使用位置非法" }),
  FK_C059: Object.freeze({ severity: 'warning', reserved: false, message: "warning：远程 Skill 无 integrity" }),
  FK_C060: Object.freeze({ severity: 'error', reserved: false, message: "Human 修订区域或失败路由不合法" }),
  FK_C061: Object.freeze({ severity: 'error', reserved: false, message: "Human 修订区域含非法节点或失败边" }),
  FK_C070: Object.freeze({ severity: 'error', reserved: false, message: "terminal status 非法" }),
  FK_C080: Object.freeze({ severity: 'error', reserved: false, message: "非法回边" }),
  FK_C090: Object.freeze({ severity: 'error', reserved: false, message: "Mermaid id 撞名" }),
  FK_R001: Object.freeze({ severity: 'error', reserved: false, message: "AOT 源缺失、source 越界、源 / 正文哈希不符，或 check 已有产物不一致" }),
  FK_R002: Object.freeze({ severity: 'error', reserved: false, message: "when 类型 / 布尔违约、human / verification 返回非法、comment 非法、checkStep 非法返回" }),
  FK_R003: Object.freeze({ severity: 'error', reserved: true, message: "预留，v1 不抛" }),
  FK_R004: Object.freeze({ severity: 'error', reserved: false, message: "agent 重试耗尽，含 reasons、条件性 cause" }),
  FK_R008: Object.freeze({ severity: 'error', reserved: false, message: "工作流输入契约校验失败" }),
  FK_R009: Object.freeze({ severity: 'error', reserved: false, message: "工作流输出契约校验失败" }),
  FK_R010: Object.freeze({ severity: 'error', reserved: false, message: "本地 Skill 缺失；不承诺稳定的 cause 形状" }),
  FK_R011: Object.freeze({ severity: 'error', reserved: false, message: "Skill 越界、URL 非法、本地使用 integrity 或运行时 integrity 格式非法" }),
  FK_R012: Object.freeze({ severity: 'error', reserved: false, message: "非 HTTPS、主机未放行、跨源重定向" }),
  FK_R013: Object.freeze({ severity: 'error', reserved: false, message: "远程内容与 integrity 不符" }),
  FK_R014: Object.freeze({ severity: 'error', reserved: false, message: "远程读取失败，或本地 / 远程严格 UTF-8 解码失败，cause 必有" }),
});
