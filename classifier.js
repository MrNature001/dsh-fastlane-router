// Pure local task classifier. It knows capability roles and task signals only;
// it never contains provider ids, model ids or API details. Zero model calls.

export const ROLE_PRIORITY = [
  'multimodal_screen',
  'gui_automation',
  'terminal_devops',
  'docs_long_context',
  'math_reasoning',
  'code_backend_strong',
  'frontend_ui',
  'knowledge_pro',
  'creative_chinese',
];

export const ROLE_LABELS = Object.freeze({
  simple_default: '普通问答/简单默认',
  code_backend_strong: '复杂后端/系统架构/算法工程',
  frontend_ui: '前端/UI/Web',
  creative_chinese: '中文/创意写作/去AI味',
  math_reasoning: '数学/形式推理/竞赛题',
  knowledge_pro: '科学/法律/金融/专业知识',
  gui_automation: '电脑操作/桌面自动化/GUI',
  terminal_devops: '终端/DevOps/批量脚本',
  docs_long_context: '文档/表格/长上下文',
  multimodal_screen: '多模态/截图读屏',
});

const ROLE_ENTRIES = {
  multimodal_screen: [
    ['OCR/文字识别', /OCR|文字识别|图像识别|图片识别|图像理解|多模态|视觉识别|读屏|识别(?:这张|该|多张|图片|截图|扫描件|票据).{0,12}(?:文字|内容|图表|数据)?|提取.{0,8}(?:截图|图片|扫描件).{0,8}(?:文字|表格|数据)/iu, 4],
    ['看图理解', /看懂(?:这张|这幅|图片|截图)|看图说话|图片(?:中|里)的(?:内容|信息|文字)|(?:截图|图片|扫描件)(?:内容|信息|文字)(?:识别|提取|初筛|整理)|复杂截图|多张截图/iu, 4],
    ['复杂图像分析/终审', /(?:分析|解读|审查|审核|终审|评估).{0,12}(?:截图|图片|图像|扫描件)|(?:截图|图片|图像|扫描件).{0,16}(?:分析|审查|终审|风险|逻辑错误|异常|对比)/iu, 4],
  ],
  gui_automation: [
    ['桌面自动化', /桌面操作|操作桌面|桌面自动化|电脑操作|操作电脑|桌面上的|我的电脑|desktop automation|computer use/iu, 4],
    ['GUI/UIA', /\bGUI\b|图形界面|界面操作|操作界面|\bUIA\b|UIAutomation|\baccessibility tree\b/iu, 4],
    ['鼠标/键盘/窗口', /鼠标|键盘|任务栏|托盘|窗口(?:上|里|中|切换|操作)|\bmouse\b|\bkeyboard\b|\btaskbar\b|\bhotkey\b/iu, 3],
    ['打开/操作应用', /打开.{0,12}(?:软件|应用|窗口|微信|QQ|浏览器|资源管理器|Excel|Word|WPS|设置|记事本|计算器)|(?:自动化|自动).{0,6}(?:操作|控制).{0,8}(?:软件|应用|浏览器|桌面|窗口)/iu, 4],
    ['点击/拖拽/键入', /点击|单击|双击|右键|拖动|键入|滚动屏幕|\bclick\b|\bdrag\b/iu, 3],
    ['截图验证', /截图(?:确认|验证|检查|比对)|截屏/iu, 2],
  ],
  terminal_devops: [
    ['终端/脚本', /终端|命令行|命令提示符|\bshell\b|\bbash\b|\bzsh\b|PowerShell|(?<![\w])cmd\b|\bgit\b|\bSSH\b|\bWSL\b/iu, 3],
    ['批量脚本', /(?:批量|自动化).{0,10}(?:脚本|重命名|处理|任务|部署)|(?:写|编写|生成).{0,12}(?:Python|Shell|Bash|PowerShell|Node|脚本).{0,12}(?:脚本|程序|批量|处理|重命名)?/iu, 3],
    ['DevOps/容器', /\bDocker\b|Dockerfile|\bDevOps\b|\bCI\/CD\b|\bKubernetes\b|\bk8s\b|\bNginx\b|\bsystemd\b|\bcron\b|定时任务|容器(?:不断)?重启|流水线|部署脚本|发布脚本|服务器运维/iu, 3],
    ['复杂排障', /复杂排障|线上故障|线上排查|排查.{0,12}(?:日志|服务|进程|故障|根因)|日志.{0,8}(?:分析|排查|定位)|性能瓶颈|磁盘(?:满|空间)|端口占用|进程(?:崩溃|退出|卡死)|死循环脚本/iu, 3],
  ],
  docs_long_context: [
    ['文档/表格', /\b(?:Word|Excel|PPT|PDF|Markdown)\b|文档|电子表格|工作表|幻灯片|演示文稿|会议纪要|知识库|扫描件(?:整理|录入)/iu, 2],
    ['摘要/初筛', /(?:批量|大量|大批量|海量).{0,10}(?:摘要|总结|初筛|整理|提取|归类)|摘要(?:提炼|生成|整理)|信息抽取|初筛|提取(?:要点|信息|条款|字段|数据)/iu, 2],
    ['长文本', /长文本|长上下文|长文档|长文(?:章)?(?:推理|分析|润色|整理)|超长(?:文档|文本|上下文|报告)|跨文档|多份(?:文档|报告|表格)|几十页|(?:50|100)页/iu, 3],
  ],
  math_reasoning: [
    ['数学对象', /数学|微积分|线性代数|概率论|数理统计|数论|组合数学|几何|拓扑|泛函|矩阵|行列式|特征值|不等式|方程组|微分方程|不定积分|定积分|极限|随机变量|贝叶斯|假设检验|回归分析/iu, 3],
    ['证明/定理', /数学证明|形式化证明|严格证明|证明题|求证|请证明|试证明|证明[：:]|证明(?:以下|下列|这个|该|一个)?(?:命题|结论|不等式|等式)|定理|引理|推论|形式化验证|形式逻辑|\bprove\b|\bproof\b|\btheorem\b|\blemma\b|\bolympiad\b|\bPutnam\b|\bIMO\b/iu, 3],
    ['竞赛数学', /竞赛题|奥数|数学竞赛|数学建模|建模竞赛/iu, 3],
    ['求解/英文数学', /求解方程|解方程|求极限|求导|矩阵运算|排列组合|\beigenvalue\b|\bintegral\b|\bderivative\b|\bmatrix\b|\bequation\b|\bprobability\b/iu, 3],
  ],
  code_backend_strong: [
    ['后端/架构', /后端|服务端|系统架构|架构设计|架构方案|复杂架构|架构演进|软件架构|技术架构|微服务|分布式|高并发|高可用|高吞吐|负载均衡|消息队列|缓存一致性|数据库设计|表结构设计|分库分表|\bbackend\b|\bmicroservices?\b|\bhigh[- ]concurrency\b/iu, 3],
    ['算法/底层', /数据结构|算法实现|算法设计|复杂算法|算法优化|动态规划|图论算法|排序算法|二叉树|红黑树|线段树|并查集|操作系统内核|编译器|虚拟机|并发编程|多线程|内存管理|性能调优|性能优化|系统重构|系统设计|\balgorithm\b|\bleetcode\b|\brefactor(?:ing)?\b|\bperformance optimization\b|\bsystem design\b/iu, 3],
    ['工程排错', /复杂.{0,8}(?:调试|问题|故障|实现|需求)|生产事故|死锁|内存泄漏|竞态条件|崩溃日志|核心转储|\bdeadlock\b|\bmemory leak\b|\brace condition\b|\bstack trace\b/iu, 3],
    ['架构评审/关键代码终审', /架构(?:风险|评审|审查|终审|问题|质量)|核心(?:交易|业务|金融)?系统|并发安全|线上事故|代码审查|代码审计|安全审计|关键模块终审/iu, 3],
  ],
  frontend_ui: [
    ['前端', /前端开发|前端工程|前端界面|前端组件|前端项目|\bfrontend\b|\bfront[- ]end\b/iu, 4],
    ['Web 技术栈', /\b(?:HTML|CSS|JavaScript|TypeScript|React|Vue|Svelte|Next\.js|Tailwind|Vite|Webpack)\b/iu, 3],
    ['页面开发', /(?:做|写|实现|设计|开发|重构|美化|复刻|搭建|制作|修改|优化|重写).{0,16}(?:网页|页面|界面|官网|落地页|着陆页|网站|小程序|仪表盘|组件库)|界面设计|UI设计|交互设计|\bUI\b|\bUX\b|\blanding page\b|\bdashboard\b|\bresponsive\b/iu, 3],
    ['样式/组件', /响应式|配色|动画效果|组件库|导航栏|侧边栏|字体排版|\bTailwind\b|\bCSS\b/iu, 2],
  ],
  knowledge_pro: [
    ['法律', /法律|法条|法规|合同|协议条款|诉讼|仲裁|律师|侵权|知识产权|专利|商标|合规|刑法|民法|劳动法/iu, 3],
    ['金融财税', /金融|股票|证券|估值|财报|财务报表|会计|税务|审计|\bDCF\b|\bNPV\b|\bIRR\b|\bEBITDA\b|资产负债表|利润表|现金流量|投资组合|基金|债券|期货|期权|宏观经济|通胀|利率/iu, 3],
    ['医学健康', /医学|临床|诊断|症状|药物|用药|剂量|疾病|病理|药理|医院|治疗方案|心理健康|抑郁|焦虑症|疫苗/iu, 3],
    ['自然科学', /物理|化学|生物|天文|量子|相对论|热力学|电磁|电路|遗传|基因|细胞|免疫|材料科学|流体力学|地质|\bphysics\b|\bchemistry\b|\bbiology\b|\bastronomy\b/iu, 3],
    ['学术专业', /科研|论文|文献|学术|法学|经济学|金融学|心理学|社会学|历史学|哲学|专业领域|行业研究|文献综述|研究设计|\bthesis\b|\bacademic\b|\bliterature review\b|\blegal\b|\bfinancial\b|\bmedical\b|\bscientific\b/iu, 3],
  ],
  creative_chinese: [
    ['中文写作', /写作|作文|文章|文案|公众号|推文|小红书笔记|博客|演讲稿|发言稿|致辞|主持词|颁奖词|心得体会|读后感|书评|影评|散文|随笔|书信|工作总结|述职报告|汇报材料|倡议书|感谢信|慰问信|新闻稿|通讯稿|广告语|宣传语|slogan|\bessay\b|\bblog post\b|\barticle\b/iu, 3],
    ['创意体裁', /小说|故事|诗歌|短诗|情诗|现代诗|古体诗|藏头诗|写诗|作诗|赋诗|写.{0,12}(?:诗|歌词|对联|剧本)|对联|歌词|剧本|段子|creative writing|\bpoem\b|\bstory\b|\blyrics\b/iu, 3],
    ['改写润色', /改写|润色|去\s*AI\s*味|口语化|更自然|更像人写|模仿.{0,6}风格|降低\s*AI\s*痕迹|改稿|\brewrite\b|\bpolish\b|\bparaphrase\b/iu, 3],
    ['文学表达', /描写|描绘|刻画|画面感|文采|修辞|比喻|拟人|排比|抒情|押韵|对仗|意境|韵味|文风|笔触/iu, 3],
  ],
};

const GENERIC_CODE = /代码|编程|程序|脚本|函数|接口|变量|\bbug\b|调试|测试|编译|报错|异常|部署|服务器|终端|命令行|\bshell\b|正则|\bSQL\b|\bGit\b|DSH|插件|配置|安装|\bAPI\b|\bSDK\b|Python|Java|Rust|C\+\+|C#|PowerShell|Bash|JSON|YAML/iu;

export const FINAL_REVIEW = /终审|最终审稿|最终审查|最终复核|终审把关|最后把关|最终质量检查|关键代码审查|定稿审核|最终把关|final review|final audit|critical review/iu;

const DIFFICULTY_SIGNALS = [
  ['高并发/分布式/生产级', /高并发|高可用|高吞吐|分布式|大规模|生产级|企业级|海量|超大规模/iu, 1],
  ['系统架构/复杂架构', /系统架构|复杂架构|架构设计|架构方案|架构演进|软件架构|技术架构|\barchitecture\b/iu, 1],
  ['从零/端到端', /从零实现|从零搭建|完整实现|端到端|全栈|生产可用|\bend[- ]to[- ]end\b|\bfrom scratch\b|\bproduction[- ]grade\b/iu, 1],
  ['深入/系统/全面', /深入|系统性|全面分析|详细分析|综合研究|深度研究|全面审查|全面评估|详细论证|\bdeep dive\b|\bcomprehensive\b|\brigorous\b/iu, 1],
  ['严格/竞赛', /严格证明|形式化证明|竞赛题|奥数|数学竞赛|高阶推理|\bolympiad\b|\bPutnam\b|\bIMO\b/iu, 1],
  ['复杂/多步/优化', /复杂|极难|最难|高难度|多步骤|多步推理|性能优化|性能瓶颈|系统重构|关键约束|\bcomplex\b|\bmulti[- ]step\b|\boptimi[sz]e\b|\brefactor(?:ing)?\b/iu, 1],
  ['故障/异常分析', /复杂排障|线上故障|根因|异常分析|故障分析|容器不断重启|反复失败|连续失败|死循环|竞态|内存泄漏|\brace\b|deadlock/iu, 2],
  ['超长/跨文档/多图', /超长|长上下文|跨文档|多份(?:文档|报告|表格)|大量(?:截图|图片|表格)|多张(?:截图|图片)|几十页|(?:50|100)页/iu, 1],
  ['关键终审', FINAL_REVIEW, 1],
  ['明确提示可能较难', /可能.{0,4}(?:较难|难|复杂)|较难|有点难|有难度|难度(?:较高|很大?|高)|难题|很有挑战|挑战性(?:强|大)?|烧脑/iu, 2],
];

export function bumpDifficulty(level) {
  if (level === 'normal') return 'hard';
  return 'extreme';
}

export function scoreDifficulty(text) {
  const normalized = String(text ?? '');
  const signals = [];
  let score = 0;
  const length = normalized.length;
  if (length > 120) { score += 1; signals.push('较长输入'); }
  if (length > 500) { score += 1; signals.push('长输入'); }
  if (length > 1600) { score += 1; signals.push('超长输入'); }
  for (const [label, regex, weight] of DIFFICULTY_SIGNALS) {
    if (regex.test(normalized)) { score += weight; signals.push(label); }
  }
  if ((normalized.match(/[？?]/gu) || []).length >= 3) { score += 1; signals.push('多个问题'); }
  const level = score >= 4 ? 'extreme' : score >= 2 ? 'hard' : 'normal';
  return { level, score, signals };
}

export function detectFinalReview(text) {
  return FINAL_REVIEW.test(String(text ?? ''));
}

// GUI has two very different jobs: planning/diagnosis (text-only expert help
// is allowed) and real host interaction (DeepSeek owns the multi-step loop).
export function detectGuiMode(text) {
  const raw = String(text ?? '');
  const scrubbed = raw.replace(/(?:不|不要|别|禁止|无需|不得|勿)(?:执行|操作|点击|点屏|控制|自动操作)[^。；;\n]{0,12}/gu, ' ');
  const analysis = /规划|方案设计|策略设计|异常分析|根因分析|故障分析|复盘|仅分析|只分析|仅规划|只规划|排障建议|流程设计/iu.test(raw);
  const execution = /点击|单击|双击|右键|拖动|键入|输入|鼠标|键盘|滚动|打开.{0,12}(?:软件|应用|窗口|微信|QQ|浏览器|资源管理器|Excel|Word|WPS|设置|记事本)|启动.{0,8}(?:应用|软件|程序)|登录|截图确认|截图验证|实际操作|执行.{0,8}(?:操作|点击|步骤)/iu.test(scrubbed);
  return analysis && !execution ? 'planning_analysis' : 'execution';
}

/**
 * Classify one user message into a capability slot plus zero-token difficulty.
 * Heuristic signals are intentionally local and model-name agnostic.
 */
export function classifyTask(text, options = {}) {
  const normalized = String(text ?? '').replace(/\r\n/gu, '\n').trim();
  const config = { minRoleScore: 3, ...options };
  const scores = Object.fromEntries(['simple_default', ...ROLE_PRIORITY].map(role => [role, 0]));
  const signals = Object.fromEntries(['simple_default', ...ROLE_PRIORITY].map(role => [role, []]));
  for (const [role, entries] of Object.entries(ROLE_ENTRIES)) {
    for (const [label, regex, weight] of entries) {
      if (regex.test(normalized)) { scores[role] += weight; signals[role].push(label); }
    }
  }
  if (options.hasImage === true) { scores.multimodal_screen += config.minRoleScore; signals.multimodal_screen.push('含图像输入'); }
  const genericCode = GENERIC_CODE.test(normalized);
  const baseDifficulty = scoreDifficulty(normalized);
  let role = 'simple_default';
  let bestScore = 0;
  let reason = normalized.length === 0 && options.hasImage === true ? 'image-only' : 'default';
  for (const candidate of ROLE_PRIORITY) {
    if (scores[candidate] >= config.minRoleScore && scores[candidate] > bestScore) {
      role = candidate; bestScore = scores[candidate]; reason = 'role-signals';
    }
  }
  if (role === 'simple_default' && genericCode && baseDifficulty.score >= 2) {
    role = 'code_backend_strong'; reason = 'generic-code-complex';
  }
  const finalReview = detectFinalReview(normalized);
  let difficulty = baseDifficulty.level;
  // Volume alone is not reasoning difficulty for these bulk-first slots:
  // hundreds of pages can still be a cheap DeepSeek triage. They escalate only
  // when the wording asks for complex reasoning, cross-document judgement or
  // final review; otherwise a large batch would never enjoy the fast path.
  if (role === 'docs_long_context' && difficulty !== 'normal' && !finalReview
      && !/长文(?:推理|分析|论证|审阅|写作)|复杂.{0,12}(?:推理|分析|论证)|深度(?:分析|推理)|综合推理|严谨论证|权衡|比较.{0,8}(?:观点|论证|方案)|逻辑漏洞|系统性综述|终审|最终审稿/iu.test(normalized)) difficulty = 'normal';
  if (role === 'multimodal_screen' && difficulty !== 'normal' && !finalReview
      && !/复杂截图|多图.{0,8}(?:对比|推理)|截图.{0,12}(?:复杂|终审|推理|异常|根因)|(?:复杂|异常|逻辑|根因).{0,12}(?:分析|判断)/iu.test(normalized)) difficulty = 'normal';
  return {
    role,
    difficulty: finalReview && difficulty === 'normal' ? 'hard' : difficulty,
    baseDifficulty: difficulty,
    finalReview,
    guiMode: role === 'gui_automation' ? detectGuiMode(normalized) : null,
    difficultyScore: baseDifficulty.score,
    difficultySignals: baseDifficulty.signals,
    scores, signals, genericCode, reason,
    chars: normalized.length,
    hasImage: options.hasImage === true,
  };
}

// Conversation-level @ds marker / explicit account-only instruction. Returns
// the pinned role flag for compatibility; text with questions/quoted examples
// is deliberately excluded.
export function detectPinnedRole(text) {
  const normalized = String(text ?? '').normalize('NFKC').replace(/```[\s\S]*?```|`[^`]*`|“[^”]*”|「[^」]*」/gu, ' ').replace(/[\u200B-\u200D\uFEFF]/gu, '');
  const compact = normalized.replace(/[ \t]+/gu, ' ').trim();
  if (!compact) return null;
  if (/^@ds(?=$|[\s,，。；;:：]|[表明这轮本请帮用锁仅只固全一始优])/iu.test(compact)
      || /(?:^|[\s,，。；;:：])@ds(?=$|[\s,，。；;：]|[表明这轮本请帮用锁仅只固全一始优])/iu.test(compact)) return 'pinned';
  const account = /(?:deepseek|深度求索)[\s_-]*(?:(?:的|可)?\s*(?:官方)?\s*(?:账号|帐号|帐户|账户)|(?:官方)?account)(?:的)?\s*(?:模型|model)?/giu;
  if (!account.test(compact)) return null;
  account.lastIndex = 0;
  const directive = /(?:使用|用|采用|指定|锁定|固定(?:使用|用)?|切换(?:到|至|成|为)?|换(?:成|到)?|改(?:用|成|为)?|只(?:用|使用)?|仅(?:用|使用)?|优先(?:使用|用)?)/gu;
  for (let match; (match = account.exec(compact)) !== null;) {
    const clause = compact.slice(Math.max(0, match.index - 16), match.index).split(/[\n。；;！!,，：:]/u).at(-1) ?? '';
    const verb = clause.match(directive);
    if (!verb) continue;
    const prefix = clause.slice(0, verb.index);
    if (/(?:如何|怎么|怎样|为什么|为何|能否|可否|是否|请问|解释|了解|咨询|询问|不要|不得|禁止|无需|不必|不能|不可|不准|切勿|勿|不是|并非|别|不)[^，。；;\n]{0,8}$/u.test(prefix)) continue;
    return 'pinned';
  }
  return null;
}
