'use strict';

// 生成自签 PDF 签章测试证书（根 CA + 签章叶子证书，有效期 10 年）。
// 用法：node scripts/pdf-cert-gen.cjs [--dir=data/pdf-sign] [--force]
// 生产环境请把企业正式证书/私钥/证书链/根 CA 配到对应环境变量，不能用本脚本的测试证书替代。

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const args = process.argv.slice(2);
const dirArg = args.find(arg => arg.startsWith('--dir='));
const force = args.includes('--force');
const dir = path.resolve(dirArg ? dirArg.slice(6) : path.join(__dirname, '..', 'data', 'pdf-sign'));
const rootCert = path.join(dir, 'root.pem');
const leafCert = path.join(dir, 'leaf.pem');
const leafKey = path.join(dir, 'leaf.key.pem');
const rootKey = path.join(dir, 'root.key.pem');
const leafCsr = path.join(dir, 'leaf.csr');
const leafExt = path.join(dir, 'leaf.ext');

if (!force && fs.existsSync(rootCert) && fs.existsSync(leafCert) && fs.existsSync(leafKey)) {
  console.log('证书已存在：' + dir + '（如需覆盖请加 --force）');
  printEnv();
  process.exit(0);
}

function openssl(/** @type {string[]} */ argv) {
  const result = spawnSync('openssl', argv, { encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    console.error('openssl 执行失败：' + (result.error ? result.error.message : String(result.stderr || result.stdout).slice(0, 500)));
    process.exit(1);
  }
}

fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(leafExt, 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,nonRepudiation\nextendedKeyUsage=emailProtection\n');
openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', rootKey, '-out', rootCert, '-days', '3650',
  '-subj', '/CN=SafeOffice Self-Signed PDF Root CA/O=SafeOffice Local Test',
  '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
openssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', leafKey, '-out', leafCsr,
  '-subj', '/CN=SafeOffice Self-Signed PDF Signer/O=SafeOffice Local Test']);
openssl(['x509', '-req', '-in', leafCsr, '-CA', rootCert, '-CAkey', rootKey, '-CAcreateserial',
  '-out', leafCert, '-days', '3650', '-extfile', leafExt]);
for (const temp of [rootKey, leafCsr, leafExt, path.join(dir, 'root.srl')]) fs.rmSync(temp, { force: true });
try { fs.chmodSync(leafKey, 0o600); } catch { /* Windows 无 POSIX 权限 */ }
console.log('已生成自签测试证书：' + dir);
printEnv();

function printEnv() {
  console.log('\n本地运行（prototype 目录）或容器 /app/data/pdf-sign 对应配置：');
  const docker = dir.replace(/\\/g, '/').replace(/^.*?\/prototype\//, '/app/');
  console.log('SAFE_OFFICE_PDF_SIGN_CERT=' + docker + '/leaf.pem');
  console.log('SAFE_OFFICE_PDF_SIGN_KEY=' + docker + '/leaf.key.pem');
  console.log('SAFE_OFFICE_PDF_SIGN_CHAIN=' + docker + '/root.pem');
  console.log('SAFE_OFFICE_PDF_SIGN_CA=' + docker + '/root.pem');
}
