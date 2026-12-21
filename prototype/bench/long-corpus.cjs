'use strict';

// 万篇长文档检索语料与工具（bench/bge-long-concurrent.cjs、bench/bge-long-http.cjs 共用）。

const targets = [
  ['T1', '差旅费用管理办法', '员工出差住宿费限额为每天五百元，交通费按实报销，须附出差审批单与发票。'],
  ['T2', '薪酬制度', '员工工资于每月十五日通过银行转账发放，绩效奖金按季度核算。'],
  ['T3', '考勤与请假管理办法', '事假须提前三天提交申请，病假须附医院证明，年假按工龄计算。'],
  ['T4', '采购管理办法', '单项采购金额超过五万元须公开招标，两万元以上须进行三家比价。'],
  ['T5', '保密管理制度', '涉密人员离职后保密义务仍持续三年，违反者承担赔偿责任。'],
  ['T6', '合同审批管理办法', '合同签署前须经法务审核并由总经理批准，方可加盖公章。'],
  ['T7', '费用报销管理办法', '发票遗失须提供情况说明及复印件，经财务负责人审批后可报销。'],
  ['T8', '培训管理办法', '公司组织的岗位培训费用由公司承担，个人申请的外部培训需服务满一年。'],
  ['T9', '固定资产管理办法', '办公电脑使用满五年可申请报废，须经信息部门检测与资产管理员登记。'],
  ['T10', '会议室管理制度', '会议室须提前一天预订，冲突时按申请时间优先，重要会议可协调调整。'],
];
const queries = [
  ['出差住宿限额', 'T1'], ['工资发放', 'T2'], ['请假申请期限', 'T3'], ['采购招标金额', 'T4'], ['保密义务期限', 'T5'],
  ['合同盖章审批', 'T6'], ['发票丢失报销', 'T7'], ['培训费用承担', 'T8'], ['办公电脑报废', 'T9'], ['会议室预订冲突', 'T10'],
];
const fillerTopics = [
  ['档案借阅', '档案借阅须填写申请单，经档案管理员登记后可在阅览室查阅，借阅期限为十个工作日，逾期须办理续借手续。'],
  ['公务用车', '公务用车须提前在平台申请，驾驶员按派车单出车并登记里程，车辆返回后应停放在指定车位并填写使用记录。'],
  ['职工食堂', '职工食堂每日供应三餐，就餐人员须刷卡并按序取餐，餐具使用后放回回收处，外来人员就餐须办理临时餐卡。'],
  ['消防安全', '消防通道须保持畅通，灭火器每月巡检一次并记录压力表读数，发现问题应及时报修并更新巡检台账。'],
  ['绿化保洁', '公共区域每日清扫两次，绿植每周浇水并修剪枯枝，会议室使用后应及时清理桌面与地面垃圾。'],
  ['机房巡检', '机房每日巡查温湿度与设备指示灯，异常时登记工单，并按规定对服务器备份状态进行核对与确认。'],
  ['访客登记', '访客须在前台出示证件登记，领取临时访客证并由接待人陪同，离开时应交回访客证并记录离开时间。'],
  ['垃圾清运', '生活垃圾与可回收物分类投放，清运车辆每日定时收运，垃圾桶应定期清洗并保持周边地面整洁。'],
  ['电梯维保', '电梯每十五日进行一次维保，年检合格标志须张贴在轿厢内，发生困人故障时应立即联系值班人员。'],
  ['停车场管理', '内部车辆凭通行证停放，外来车辆按访客登记并限时停留，不得占用消防通道与专用充电车位。'],
  ['快递收发', '快递统一送至收发室，收件人凭工牌签收并当日领取，贵重物品需当面开箱验收后登记签收。'],
  ['空调使用', '空调温度夏季不低于二十六度，下班前关闭电源与门窗，发现制冷异常时应及时向后勤部门报修。'],
  ['灭鼠消杀', '每季度的虫害消杀提前公告，食品区域须做好遮盖，作业结束后应清理残留药剂并记录作业范围。'],
  ['钥匙借用', '钥匙借用须登记用途与归还时间，交接班时清点数量，遗失钥匙应立即报告并办理更换锁具手续。'],
  ['净水饮水', '饮水机滤芯每半年更换，更换记录由后勤人员签字确认，发现漏水或异味应立即停用并报修。'],
  ['照明节能', '公共走廊采用感应照明，非工作时段关闭无人区域照明，节假日前应检查并关闭非必要用电设备。'],
];
const firstSentence = '第一条 为规范公司相关管理工作，明确岗位职责与办理流程，结合各部门实际情况制定本细则，全体员工应遵照执行。';
const tailSentence = '第十条 本细则自发布之日起施行，由综合管理部门负责解释与修订，原有规定与本细则不一致的以本细则为准。';

function makeLongDoc(indexNumber) {
  const [topic, sentence] = fillerTopics[indexNumber % fillerTopics.length];
  const departments = ['综合部', '财务部', '人事部', '市场部', '研发部', '行政部'];
  const department = departments[indexNumber % departments.length];
  const targetLength = 800 + (indexNumber % 5) * 100;
  const lines = [firstSentence.slice(0, 120) + '，' + department + topic + '第' + indexNumber + '号规定：' + sentence.slice(0, 150),
    sentence + '具体办理人员应核对申请材料是否齐全，涉及金额的应附计算明细，审批完成后按流程归档保存。',
    ('第' + (indexNumber % 997) + '条 ' + department + topic + '记录须由经办人签字并注明日期，' + sentence + tailSentence), tailSentence];
  let body = '';
  const pieces = [];
  for (const line of lines) {
    if (body.length >= targetLength) break;
    pieces.push(line);
    body += (body ? '\n' : '') + line;
  }
  while (body.length < targetLength) {
    const extra = ('补充规定：' + sentence + ' ').slice(0, 80);
    pieces.push(extra);
    body += '\n' + extra;
  }
  return { title: department + topic + '管理办法（第' + indexNumber + '号）', body: body.slice(0, Math.min(targetLength + 120, body.length)) };
}

function syntheticVector(seed) {
  let state = (seed >>> 0) || 1;
  const vector = new Float32Array(512);
  let norm = 0;
  for (let i = 0; i < vector.length; i++) {
    state ^= state << 13; state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5; state >>>= 0;
    const value = state / 0xffffffff - 0.5;
    vector[i] = value;
    norm += value * value;
  }
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < vector.length; i++) vector[i] /= norm;
  return vector;
}

function percentile(sorted, ratio) {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))];
}

module.exports = { targets, queries, makeLongDoc, syntheticVector, percentile };
