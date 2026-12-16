'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { signPdf, verifyPdf, loadSigner, loadTrust, signerInfo } = require('../src/pdf-sign.cjs');
const { startServer } = require('../server.cjs');

const fixtures = path.join(__dirname, 'fixtures');
const certPem = fs.readFileSync(path.join(fixtures, 'pdf-leaf.crt'), 'utf8');
const keyPem = "-----BEGIN PRIVATE KEY-----\n" + fs.readFileSync(path.join(fixtures, 'pdf-leaf.key.b64'), 'utf8').trim() + "\n-----END PRIVATE KEY-----\n";
const rootPem = fs.readFileSync(path.join(fixtures, 'pdf-root.crt'), 'utf8');

function tinyPdf() {
  const objects = [
    '1 0 obj\n<</Type /Catalog /Pages 2 0 R>>\nendobj\n',
    '2 0 obj\n<</Type /Pages /Kids [3 0 R] /Count 1>>\nendobj\n',
    '3 0 obj\n<</Type /Page /Parent 2 0 R /MediaBox [0 0 595 842]>>\nendobj\n',
  ];
  let text = '%PDF-1.4\n';
  const offsets = [0];
  for (const object of objects) { offsets.push(text.length); text += object; }
  const xref = text.length;
  text += 'xref\n0 4\n0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) text += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  text += 'trailer\n<</Size 4 /Root 1 0 R>>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(text, 'latin1');
}

test('PDF 数字签章：CMS 生成与证书链验真、篡改与错误根证书检测', () => {
  const raw = tinyPdf();
  const signed = signPdf(raw, { certPem, keyPem, chainPems: [rootPem], name: '测试签章', reason: '审查报告', location: '本地' });
  assert.ok(signed.length > raw.length);
  assert.equal(signed.subarray(0, 5).toString('latin1'), '%PDF-');
  const result = verifyPdf(signed, { caPems: [rootPem] });
  assert.equal(result.valid, true);
  assert.equal(result.digestValid, true);
  assert.equal(result.signatureValid, true);
  assert.equal(result.certificateValid, true);
  assert.equal(result.chainValid, true);
  assert.equal(result.signer.subject, 'CN=SafeOffice Test PDF Signer, O=SafeOffice Test');
  assert.equal(result.chain.length, 2);
  assert.equal(result.errors.length, 0);

  const tampered = Buffer.from(signed);
  tampered[20] ^= 1;
  const bad = verifyPdf(tampered, { caPems: [rootPem] });
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.some(error => /摘要|签名/.test(error)));

  const untrusted = verifyPdf(signed, { caPems: [] });
  assert.equal(untrusted.valid, false);
  assert.equal(untrusted.chainValid, false);
  assert.ok(untrusted.errors.some(error => /受信任根证书/.test(error)));

  const unsigned = verifyPdf(raw, { caPems: [rootPem] });
  assert.equal(unsigned.valid, false);
  assert.ok(unsigned.errors.some(error => /未找到数字签名/.test(error)));
});

test('PDF 签章证书配置：环境变量文件加载与 HTTP 验真接口', async t => {
  const saved = {};
  for (const name of ['SAFE_OFFICE_PDF_SIGN_CERT', 'SAFE_OFFICE_PDF_SIGN_KEY', 'SAFE_OFFICE_PDF_SIGN_CHAIN', 'SAFE_OFFICE_PDF_SIGN_CA']) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  assert.equal(loadSigner(process.env), null);
  assert.equal(signerInfo(process.env).configured, false);
  process.env.SAFE_OFFICE_PDF_SIGN_CERT = path.join(fixtures, 'pdf-leaf.crt');
  process.env.SAFE_OFFICE_PDF_SIGN_KEY = keyPem.replace(/\n/g, '\\n');
  process.env.SAFE_OFFICE_PDF_SIGN_CHAIN = path.join(fixtures, 'pdf-root.crt');
  process.env.SAFE_OFFICE_PDF_SIGN_CA = path.join(fixtures, 'pdf-root.crt');
  assert.ok(loadSigner(process.env));
  assert.equal(loadTrust(process.env).length, 1);
  assert.equal(signerInfo(process.env).configured, true);

  const signed = signPdf(tinyPdf(), { certPem, keyPem, chainPems: [rootPem], name: 'HTTP 验真' });
  const server = await startServer({ port: 0 });
  t.after(() => server.close());
  const response = await fetch(server.url + '/api/writing/verify-pdf', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: signed.toString('base64') }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.valid, true);
  assert.equal(body.signer.subject, 'CN=SafeOffice Test PDF Signer, O=SafeOffice Test');

  const badResponse = await fetch(server.url + '/api/writing/verify-pdf', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: Buffer.from('not a pdf').toString('base64') }),
  });
  assert.equal(badResponse.status, 400);
});
