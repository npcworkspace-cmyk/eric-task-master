import test from 'node:test';
import assert from 'node:assert/strict';
import { articleHeading, rankLinks, rankPassages } from '../src/lib/agent-intent.mjs';

test('only an exact document title segment can disambiguate supporting landmark titles',()=>{
  const rows=['Field facilities','Related news','See more'].map(text=>({type:'heading',level:1,text}));
  assert.equal(articleHeading(rows,'Field facilities – Research Institute'),rows[0]);
  assert.equal(articleHeading(rows,'Research Institute'),undefined);
  assert.equal(articleHeading([...rows,{...rows[0],text:'Another subject'}],'Field facilities – Institute'),undefined);
  assert.equal(articleHeading([{type:'heading',level:2,text:'Page-level feedback'}]),undefined);
});

test('multiple h1 elements require independent title agreement; do not guess the first sidebar heading',()=>{
  const rows=['Pages','Extras','Regional transport'].map(text=>({type:'heading',level:1,text}));
  assert.equal(articleHeading(rows,'Regional Transport'),rows[2]);
  assert.equal(articleHeading(rows,'Other'),undefined);
  assert.equal(articleHeading([...rows,rows[2]],'Regional Transport'),undefined);
  const sections=['Orbit','Current pricing'].map(text=>({type:'heading',level:1,text}));
  assert.equal(articleHeading(sections,'Pricing | Orbit','How much does Orbit cost?'),sections[1]);
  assert.equal(articleHeading(sections,'Careers | Orbit','How much does Orbit cost?'),undefined);
  assert.equal(articleHeading(sections,'Pricing | Orbit','Find Orbit jobs'),undefined);
  const mixed=['Aurora Cloud','Latest cloud versions'].map(text=>({type:'heading',level:1,text}));
  assert.equal(articleHeading(mixed,'Aurora Cloud - versions','Aurora Cloud versions'),mixed[1]);
  assert.equal(articleHeading(mixed,'Aurora Cloud - versions','Aurora Cloud'),undefined);
});

const labels = (goal, ...names) => rankLinks(goal, names.map(name => ({name}))).map(({item}) => item.name);

test('gives separate questions relevant candidates across languages', () => {
  assert.deepEqual(labels('如何安装并参与贡献？', 'Pricing', 'Installation', 'Get involved', 'Privacy policy'),
    ['Installation', 'Get involved']);
  assert.deepEqual(labels('What are the tuition fees?', '报名条件', '学费', '联系方式'), ['学费']);
  assert.deepEqual(labels('请问机构的职责是什么？', 'Overview', 'Our mission', 'Staff')[0], 'Our mission');
  assert.deepEqual(labels('Where can I report a bug?', 'Annual reports', 'Issue tracker'), ['Issue tracker']);
});

test('separates polite phrasing and question stems from requested topics', () => {
  assert.deepEqual(labels('Help me find the installation guide', 'Support', 'Installation', 'Docs'), ['Installation', 'Docs']);
  assert.deepEqual(labels('请帮助我查找如何报告问题', 'Help', 'Reports', 'Issue tracker'), ['Issue tracker']);
  assert.deepEqual(labels('项目是什么以及如何安装？', 'About', 'Installation', 'Pricing'), ['About', 'Installation']);
});

test('prefers the complete named topic, preserves references and stable ties', () => {
  const items = Object.freeze(['Pricing', 'Studio pricing', 'Pricing', 'Surprise'].map((name, ref) => Object.freeze({ref, name})));
  const ranked = rankLinks('Find the Studio price', items);
  assert.deepEqual(ranked.map(entry => entry.item.ref), [1, 0, 2]);
  assert.equal(ranked[0].item, items[1]);
  assert.ok(ranked.every(entry => Number.isFinite(entry.score) && entry.score > 0));
  assert.equal(ranked[1].score, ranked[2].score);
});

test('uses local heading context for generic links but not unrelated labels', () => {
  const items = [
    {name:'Learn more', context:'Warranty'}, {name:'Learn more', context:'Jobs'},
    {name:'Privacy', context:'Warranty'}, {name:'Repair', region:'main'}
  ];
  assert.deepEqual(rankLinks('产品保修', items).map(entry => entry.item), [items[3], items[0]]);
});

test('matches novel words without rewarding substrings or empty intent', () => {
  assert.deepEqual(labels('Find the aurora', 'Aurorascope', 'ＡＵＲＯＲＡ'), ['ＡＵＲＯＲＡ']);
  assert.deepEqual(labels('查找极光观测', '北极', '极光观测站'), ['极光观测站']);
  assert.deepEqual(labels('Please find the link', 'Home', 'Learn more'), []);
  assert.deepEqual(labels('了解基本情况', 'About', 'Catalog'), ['About']);
  assert.deepEqual(labels('What is the latest version?', 'About', 'Releases'), ['Releases']);
});

test('ranks concrete answers above menu fragments, footer and repeated questions', () => {
  const answer = 'The annual subscription costs $60.';
  const lines = ['Menu | Pricing | Plans | Fees', 'What are the prices?', 'Pricing', 'All rights reserved 2025. Pricing.', answer];
  assert.equal(rankPassages('What are the prices?', lines)[0], answer);
  const hours = '本馆的开放时间为周二至周日 9:00—17:00。';
  assert.equal(rankPassages('营业时间', ['首页 | 营业时间 | 联系我们', '营业时间？', hours])[0], hours);
  assert.deepEqual(rankPassages('定价', ['About us', '安装说明']), []);
});
