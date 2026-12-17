// Topic words describe a possible destination, not an instruction to visit it.
// Keep distinct questions (e.g. install vs. download, price vs. features) distinct.
const overview = /^about\b|\b(?:overview|about us|who we are|what we do|introduct(?:ion|ory)|at a glance|why choose|background|our role|organization profile)\b|简介|概况|介绍|关于|基本情况|做什么|是干什么|为什么选择|背景/u;
const topics = [
  overview,
  /\b(?:components?|subprojects?|projects|project modules|modules|suite)\b|子项目|组件|模块/u,
  /\b(?:mission|vision|mandate|purpose|objectives?|goals?)\b|使命|职能|宗旨|愿景|目标|职责/u,
  /\b(?:history|milestones?|origins?|founded|timeline)\b|历史|历程|创立|成立于|沿革/u,
  /\b(?:team|leadership|staff|people|directors?|board members?|management)\b|团队|领导|人员|负责人|董事/u,
  /\b(?:governance|organization(?:al)? structure|how we work)\b|治理|组织架构|运作方式/u,
  /\b(?:careers?|jobs?|employment|vacancies|hiring|recruitment)\b|招聘|工作机会|职位|求职/u,
  /\b(?:contact|phone|telephone|e ?mail|call us|get in touch)\b|联系|电话|邮箱|联络/u,
  /\b(?:locations?|addresses|address|directions|where to find us|getting here|map)\b|地址|位置|路线|地图|地点|怎么去/u,
  /\b(?:opening times?|hours|when .{0,24}open)\b|营业时间|开放时间|几点开|几点关|办公时间/u,
  /\b(?:news|press|media|announcements?|headlines?)\b|新闻|媒体|公告|资讯/u,
  /\b(?:events?|calendar|conferences?|webinars?|workshops?)\b|活动|日历|会议|研讨会/u,
  /\b(?:research|studies|science|scientific)\b|研究|科研|科学/u,
  /\b(?:publications?|papers?|reports?|journals?|library)\b|出版|刊物|论文|报告|图书馆/u,
  /\b(?:data|datasets?|statistics|indicators?|figures|metrics)\b|数据|统计|指标/u,
  /\b(?:policies|policy|regulations?|legislation|laws?)\b|政策|法规|条例|法律/u,
  /\b(?:services?|what we offer)\b|服务|办事/u,
  /\b(?:apply|applications?|admissions?|enrol(?:l)?ment|how to enroll)\b|招生|入学|申请|报名/u,
  /\b(?:funding|grants?|scholarships?|financial aid)\b|资助|基金|奖学金|助学金/u,
  /\b(?:courses?|curriculum|classes|degrees?|programmes?|academics?|majors?|fields? of study|syllabus)\b|课程|专业|学位|教学大纲|学术/u,
  /\b(?:education|learning|training|tutorials?|lessons?)\b|学习|教程|培训|教育/u,
  /\b(?:examples?|samples?|demos?|showcases?|case studies|use cases?)\b|例子|示例|案例|演示|样例|应用场景/u,
  /\b(?:products?|catalog(?:ue)?|models?)\b|产品|型号|商品|产品目录/u,
  /\b(?:features?|capabilit(?:y|ies)|benefits?|what .{0,24}can do)\b|功能|特点|特性|优势|能做什么/u,
  /\b(?:specs?|specifications?|technical details|dimensions?)\b|参数|规格|尺寸/u,
  /\b(?:requirements?|compatibility|compatible|supported (?:hardware|platforms?)|architectures?|ports)\b|系统要求|运行环境|兼容|支持的平台|硬件支持/u,
  /\b(?:prices?|pricing|costs?|plans?|fees?|rates?|how much|tuition)\b|价格|定价|价钱|资费|套餐|费用|收费|多少钱|学费/u,
  /\b(?:compare|comparison|differences?)\b|比较|对比|区别|差异/u,
  /\b(?:delivery|shipping|postage)\b|配送|发货|运费|物流/u,
  /\b(?:returns?|refunds?|exchanges?)\b|退款|退货|退换/u,
  /\b(?:warrant(?:y|ies)|guarantees?|repairs?)\b|保修|质保|维修/u,
  /\b(?:support|help|assistance|troubleshooting|customer care|ask a question)\b|支持|帮助|客服|故障排查|求助|咨询|提问/u,
  /\b(?:faqs?|frequently asked questions|commonly asked|common questions|q and a)\b|常见问题|问答|常见疑问/u,
  /\b(?:privacy|personal data|data protection)\b|隐私|个人信息保护/u,
  /\b(?:terms|conditions of use|legal)\b|条款|使用协议|法律声明/u,
  /\b(?:docs?|documentation|manuals?|guides?|handbook|user reference)\b|文档|手册|指南/u,
  /\b(?:getting started|get started|quick ?start|first steps|basics|beginners?|where (?:do i|to) start)\b|入门|起步|上手|新手/u,
  /\b(?:install(?:ation|ing|er)?|set ?up|deployment|deploy)\b|安装|部署|搭建/u,
  /\b(?:downloads?|get the software|binaries|installers?)\b|下载|安装包|二进制/u,
  /\b(?:versions?|releases?|editions?|changelog|what s new)\b|版本|发布记录|更新日志|改动|新变化/u,
  /\b(?:source code|sources|repository|repositories|repo|codebase)\b|源代码|源码|代码库|仓库/u,
  /\b(?:licen[cs](?:e|ing|es|ed)|copyright|permissions?)\b|授权|许可|版权|开源协议/u,
  /\b(?:contribute|contributing|contributions?|contributors?|get involved|participate|volunteer|join us)\b|贡献|参与|加入我们|志愿者/u,
  /\b(?:community|communities|forums?|discussions?|mailing lists?)\b|社区|社群|论坛|讨论|邮件列表/u,
  /\b(?:bugs?|issues?|defects?|issue tracker|feedback)\b|缺陷|错误反馈|报错|反馈问题|报告问题|问题跟踪/u,
  /\b(?:security|vulnerabilities|vulnerability|advisories)\b|安全|漏洞/u,
  /\b(?:develop(?:er|ers|ment)|engineering)\b|开发|研发/u,
  /\b(?:apis?|sdk|programming interface)\b|接口|开发工具包/u,
  /\b(?:extensions?|plugins?|integrations?|add ons?)\b|扩展|插件|集成/u,
  /\b(?:roadmap|future plans|planned features)\b|路线图|未来规划|发展规划/u
];

const common = new Set(('a an and are as at be by can could did do does for from get give go has have how i if in is it its ' +
  'learn link links me more of on or our page please read see show site tell that the their there these they this to us visit ' +
  'we website what when where which who why will with would you your find look about information details view check latest ' +
  'public one main internal heading page name relevant give mentioned own example describe describes includes included').split(' '));

const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export function articleHeading(records, documentTitle='', goal='') {
  const headings=records.filter(row=>row.type==='heading' && row.text?.trim());
  const primary=headings.filter(row=>row.level===1);
  if (primary.length<2) return primary[0] || headings.find(h=>
    !/^(?:page[- ]level feedback|feedback|related (?:links|articles)|breadcrumb|navigation|menu|share|更多链接|页面反馈)$/iu.test(h.text.trim()));
  const title=normalize(documentTitle||'');
  const exact=primary.filter(h=>normalize(h.text)===title);
  if (exact.length===1) return exact[0];
  const parts=(documentTitle||'').split(/\s+[|–—-]\s+/u).map(normalize);
  // In a collection of equal-rank headings, the page name can follow
  // the site name. Only trust a unique subtitle on a content landmark.
  if(parts.length===2 && primary.length>2 && primary[0].inMain && parts[1]===normalize(primary[0].text) &&
      !primary.slice(1).some(row=>parts.includes(normalize(row.text)))) return primary[0];
  const titled=primary.filter(h=>parts[0]===normalize(h.text));
  if (titled.length===1 && parts.length>1 && primary.every(h=>h===titled[0] ||
    /^(?:related (?:links|articles|news|content)|see more|more information|feedback|share|相关链接|更多资讯|查看更多)$/iu.test(h.text.trim()))) return titled[0];
  // A masthead and an article can both be h1. Require agreement between
  // the document title AND the user's subject, not the first h1 or logo.
  if (!documentTitle || !goal) return;
  const subject=relevance(goal), byTitle=relevance(documentTitle);
  // Score each heading once per signal. Only a unique maximum shared by
  // both signals is evidence, never a weighted trade-off or DOM-order tie.
  function winner(score) {
    let best, high = 3;
    for (const row of primary) {
      const value = score(row.text);
      if (value > high) { best = row; high = value; }
      else if (value === high) best = undefined;
    }
    return best;
  }
  const best = winner(subject);
  if (best && best === winner(byTitle)) return best;
}

// Unknown terms (proper names, technical terms, etc.) need literal matches
// even without a topic. Use overlapping Han pairs to avoid word-boundary guesses.
function keywords(text) {
  return new Set((text.match(/\p{Script=Han}+|[a-z0-9]+/gu) || []).flatMap(word => {
    if (common.has(word) || word.length < 2) return [];
    return /^\p{Script=Han}/u.test(word) ? [...word.matchAll(/(?=(..))/gu)].map(m => m[1]) : [word];
  }));
}

function relevance(goal) {
  const query = normalize(goal.replace(/https?:\/\/\S+/giu, ' '))
    .replace(/\bhelp (?:me|us)\b|(?:请)?帮(?:助)?我/gu, ' ')
    .replace(/\breport (?=(?:(?:a|an|the) )?(?:bugs?|issues?|vulnerabilit(?:y|ies))\b)/gu, '')
    .replace(/报告(?=问题|漏洞|错误)/gu, '反馈');
  const concepts = topics.filter(topic => topic.test(query));
  if (/\b(?:suite|what it includes|what s included)\b|套件|产品组成/u.test(query))
    concepts.push(/^(?:product|products|what is .+|产品|产品介绍)$/u);
  if (/\b(?:academics?|universit(?:y|ies)|schools?)\b|院校|大学/u.test(query))
    concepts.push(/\b(?:academic programs?|academics|schools?|degree programs?)\b|院系|学院|大学/u);
  if (/\b(?:advocacy|campaigns?)\b|倡议|倡导/u.test(query))
    concepts.push(/\b(?:advocacy|campaigns?)\b|倡议|倡导/u);
  if (!concepts.includes(overview) && (/\bwhat is (?:it|this)\b|(?:项目|产品|组织|平台|机构|软件|它|这)是什么/u.test(query)
    || (!concepts.length && /\bwhat is\b|是什么/u.test(query)))) concepts.push(overview);
  const wanted = keywords(query.replace(/请问|这个|网站|页面|链接|相关|找到|查看|寻找|查询|了解|信息|具体|详情|如何|什么|哪里|哪些|怎么|是否/gu, ' '));
  return text => {
    const label = normalize(text);
    const matches = concepts.filter(topic => topic.test(label)).length;
    let literal = 0;
    for (const word of keywords(label)) {
      if (wanted.has(word)) literal += /^\p{Script=Han}/u.test(word) ? 1 : 2;
    }
    return matches * 4 + Math.min(literal, 6);
  };
}

// Eligibility and authority belong to the caller. Keep the original item
// and stable document order for ties.
export function rankLinks(goal, items) {
  const scoreText = relevance(goal);
  return items.map(item => {
    const name = item.name?.trim() || '';
    const direct = scoreText(name);
    const generic = /^(?:learn more|read more|view more|more|details|view details|here|了解更多|更多|查看详情|详情|\d[\d .]*)$/u.test(normalize(name));
    const context = item.context && (direct || generic) ? scoreText(item.context) : 0;
    let score = direct + Math.min(context, 6) * (direct ? 0.2 : 0.5);
    // Prefer a short category label over a long headline containing only
    // repeated organization names. Never break ties by DOM order.
    if (name.length>72 && score<=4) score*=0.6;
    if (/\b(?:frequently|commonly|common)\b.{0,30}\b(?:questions?|asked)\b|常见问题/iu.test(goal) &&
        /^(faq|frequently asked questions|常见问题)$/iu.test(name)) score+=6;
    if (/\b(?:home|home ?page)\s*$|首页$/iu.test(name)) score=0;
    if (item.region === 'main' || item.region === 'article') score *= 1.05;
    if (item.pointer) score *= 0.7;
    return { item, score };
  }).filter(entry => entry.score > 0).sort((a, b) => b.score - a.score);
}

// For conversion questions a command often names a file extension rather
// than a product. Use this only for evidence, never to authorize navigation.
function formatTerms(goal) {
  if (!/\b(?:conver\w*|format|file|export|import|document|output|extension)\b|转换|转为|文件|文档|格式|导出|导入/iu.test(goal)) return [];
  return [/\b(?:word|docx)\b/iu, /\b(?:excel|xlsx)\b/iu, /\b(?:powerpoint|pptx)\b/iu,
    /\b(?:markdown|md)\b/iu, /\bpdf\b/iu, /\bcsv\b/iu, /\bhtml?\b/iu, /\bjson\b/iu]
    .filter(pattern=>pattern.test(goal));
}

export function missingFormatEvidence(goal,records) {
  const terms=formatTerms(goal);
  if(terms.length===2 && records.some(r=>r.example)) {
    const examples=records.filter(r=>r.example && r.text && r.text.length<700 && !/redacted|text omitted/iu.test(r.text));
    const order=[...terms].sort((a,b)=>goal.search(a)-goal.search(b));
    return !examples.some(r=>{
      const pair=outputPair(r.text);
      return pair && order[0].test(pair[0]) && order[1].test(pair[1]);
    });
  }
  return terms.length>0 && !records.some(r=>r.type!=='heading' && r.text && r.text.length<700 &&
    !/redacted|text omitted/iu.test(r.text) && terms.every(pattern=>pattern.test((r.section||'')+' '+r.text)));
}

function outputPair(text) {
  const pair=/^(.*?)\s(?:-o|--output)(?:\s+|=)(\S+)/u.exec(text);
  return pair?.slice(1);
}

// A reverse conversion often matches all the same words. Surface distinct
// input/output witnesses, even when they come from separate examples. This
// is evidence selection, not a parser or a claim that a command will work.
export function formatWitnesses(goal,examples) {
  const terms=formatTerms(goal);
  if(terms.length!==2) return [];
  const order=[...terms].sort((a,b)=>goal.search(a)-goal.search(b));
  const seen=new Set(), witnesses=[], captions=[];
  let direct;
  for(const row of examples) {
    const match=outputPair(row.text);
    if(!match)continue;
    if(!direct && order[0].test(match[0]) && order[1].test(match[1]))direct=row;
    const caption=/^from\s+(.+?)\s+to\s+/iu.exec(row.section||'');
    if(caption && terms.some(t=>t.test(caption[1]))) captions.push(row);
    for(const [side,text] of match.entries()){
      for(const term of terms) {
        const key=side+':'+term.source;
        if(!seen.has(key) && term.test(text)){seen.add(key); witnesses.push(row);}
      }
    }
  }
  return [...new Set([...(direct?[direct]:[]),...witnesses,...captions])].slice(0,5);
}

export function rankPassages(goal, texts) {
  const scoreText = relevance(goal);
  const formats=formatTerms(goal);
  const questionRequested = /\b(?:example|sample|one|a)\s+(?:common\s+)?question\b|举.{0,5}问题|一个.{0,3}问题/iu.test(goal);
  const resources = /\b(?:tutorial|book|course|learning resource)\b|教程|书籍|学习资源/iu.test(goal);
  const ranked = [...new Set(texts)].map(text => {
    let score = scoreText(text);
    for(const term of formats) if(term.test(text))score+=8;
    const sentence = /[。！？；:：]|[.!;](?:\s|$)|\b(?:is|are|was|has|can|includes?|provides?|offers?)\b/iu.test(text);
    if (sentence) score *= 1.5;
    if (/\d|[$€£￥]/u.test(text)) score *= 1.25;
    if (text.trim().length < 16 && !sentence) score *= 0.6;
    if (resources && /\b(?:tutorials?|books?|courses?|manuals?|lessons?|guides?)\b|教程|书籍|课程/iu.test(text)) score+=14;
    if (/[?？]\s*$/u.test(text)) score = questionRequested ? 100 + score : score * 0.5;
    else if (questionRequested) score = 0;
    if (/(?:[|›»·→]\s*[^|›»·→]*){2}|skip to content|all rights reserved|版权所有|跳至正文/iu.test(text)) score *= 0.15;
    return { text, score };
  }).filter(entry => entry.score > 0).sort((a, b) => b.score - a.score).map(entry => entry.text);
  // The article may expose the same sentence in a wrapper and a paragraph.
  // Keep the verbatim source so a judge can always match it to a receipt.
  const distinct = [];
  for (const text of ranked) {
    if (!distinct.some(other => Math.min(text.length,other.length) > 0.85*Math.max(text.length,other.length) &&
        (other.includes(text) || text.includes(other)))) distinct.push(text);
  }
  return distinct;
}
