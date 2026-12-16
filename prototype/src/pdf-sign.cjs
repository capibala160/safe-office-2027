'use strict';

// PDF 数字签章（PKCS#7/CMS detached，SHA-256；支持 RSA / ECDSA）与证书链验真。
// 证书/私钥通过环境变量指向 PEM 文件或直接给出 PEM 文本（\n 转义）：
//   SAFE_OFFICE_PDF_SIGN_CERT / SAFE_OFFICE_PDF_SIGN_KEY / SAFE_OFFICE_PDF_SIGN_CHAIN / SAFE_OFFICE_PDF_SIGN_CA

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const OID = {
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5',
  sha256: '2.16.840.1.101.3.4.2.1',
  rsaEncryption: '1.2.840.113549.1.1.1',
  ecdsaWithSHA256: '1.2.840.10045.4.3.2',
};
/** @type {Record<string,string>} */
const HASHES = {
  '2.16.840.1.101.3.4.2.1': 'sha256',
  '2.16.840.1.101.3.4.2.2': 'sha384',
  '2.16.840.1.101.3.4.2.3': 'sha512',
  '1.3.14.3.2.26': 'sha1',
};
const RSA_SIG_OIDS = new Set([
  '1.2.840.113549.1.1.1', '1.2.840.113549.1.1.5', '1.2.840.113549.1.1.11',
  '1.2.840.113549.1.1.12', '1.2.840.113549.1.1.13',
]);
const EC_SIG_OIDS = new Set(['1.2.840.10045.4.3.2', '1.2.840.10045.4.3.3', '1.2.840.10045.4.3.4']);
const MAX_SIGNATURE_HEX = 24000;

/** @param {number} tag @param {Buffer|Buffer[]} content */
function der(tag, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  let length;
  if (body.length < 0x80) length = Buffer.from([body.length]);
  else {
    const bytes = [];
    for (let n = body.length; n > 0; n >>= 8) bytes.unshift(n & 0xff);
    length = Buffer.from([0x80 | bytes.length, ...bytes]);
  }
  return Buffer.concat([Buffer.from([tag]), length, body]);
}
/** @param {Buffer|Buffer[]} content */
const derSeq = content => der(0x30, content);
/** @param {Buffer|Buffer[]} content */
const derSet = content => der(0x31, content);
const derNull = () => Buffer.from([0x05, 0x00]);
/** @param {Buffer} value */
const derOctet = value => der(0x04, value);
/** @param {number} tag @param {Buffer|Buffer[]} content */
const derRaw = (tag, content) => der(tag, content);

/** @param {string} oid */
function derOid(oid) {
  const parts = oid.split('.').map(Number);
  const bytes = [40 * parts[0] + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let value = parts[i];
    const stack = [value & 0x7f];
    value >>>= 7;
    while (value) { stack.unshift((value & 0x7f) | 0x80); value >>>= 7; }
    bytes.push(...stack);
  }
  return der(0x06, Buffer.from(bytes));
}

/** @param {number|bigint|Buffer} value */
function derInt(value) {
  if (Buffer.isBuffer(value)) return der(0x02, value);
  let big = BigInt(value);
  let hex = big.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  let bytes = Buffer.from(hex, 'hex');
  if (!bytes.length) bytes = Buffer.from([0]);
  if (bytes[0] & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return der(0x02, bytes);
}

/** @param {Date} date */
function utcTime(date) {
  const pad = (/** @type {number} */ value) => String(value).padStart(2, '0');
  return derRaw(0x17, Buffer.from(
    pad(date.getUTCFullYear() % 100) + pad(date.getUTCMonth() + 1) + pad(date.getUTCDate()) +
    pad(date.getUTCHours()) + pad(date.getUTCMinutes()) + pad(date.getUTCSeconds()) + 'Z', 'ascii'));
}

/** @param {Date} date */
function pdfDate(date) {
  const pad = (/** @type {number} */ value) => String(value).padStart(2, '0');
  return 'D:' + date.getUTCFullYear() + pad(date.getUTCMonth() + 1) + pad(date.getUTCDate()) +
    pad(date.getUTCHours()) + pad(date.getUTCMinutes()) + pad(date.getUTCSeconds()) + 'Z';
}

/** @param {unknown} value */
function pdfString(value) {
  const text = String(value ?? '');
  if (/^[\x20-\x7e]*$/.test(text)) return '(' + text.replace(/([\\()])/g, '\\$1') + ')';
  const little = Buffer.from('\uFEFF' + text, 'utf16le');
  const big = Buffer.alloc(little.length);
  for (let i = 0; i < little.length; i += 2) { big[i] = little[i + 1]; big[i + 1] = little[i]; }
  return '<' + big.toString('hex').toUpperCase() + '>';
}

/** @param {Buffer} buf @param {number} [offset] */
function readTlv(buf, offset = 0) {
  if (offset + 2 > buf.length) throw new Error('DER 截断');
  const tag = buf[offset];
  let length = buf[offset + 1];
  let header = 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (!count || count > 4 || offset + 2 + count > buf.length) throw new Error('DER 长度无效');
    length = 0;
    for (let i = 0; i < count; i++) length = (length << 8) | buf[offset + 2 + i];
    header += count;
  }
  const start = offset + header;
  const end = start + length;
  if (end > buf.length) throw new Error('DER 越界');
  return { tag, length, offset, start, end, header, next: end };
}

/** @param {Buffer} buf @param {any} node */
function children(buf, node) {
  const list = [];
  for (let offset = node.start; offset < node.end;) {
    const child = readTlv(buf, offset);
    list.push(child);
    offset = child.next;
  }
  return list;
}

/** @param {Buffer} buf @param {any} node */
function rawOf(buf, node) {
  return buf.subarray(node.offset, node.end);
}

/** @param {Buffer} buf @param {any} node */
function readOid(buf, node) {
  const bytes = buf.subarray(node.start, node.end);
  const parts = [Math.floor(bytes[0] / 40), bytes[0] % 40];
  let value = 0;
  for (let i = 1; i < bytes.length; i++) {
    value = (value << 7) | (bytes[i] & 0x7f);
    if (!(bytes[i] & 0x80)) { parts.push(value); value = 0; }
  }
  return parts.join('.');
}

/** @param {Buffer} buf @param {any} node */
function intContent(buf, node) {
  const bytes = buf.subarray(node.start, node.end);
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  return bytes.subarray(start).toString('hex');
}

/** @param {Buffer} certificateDer */
function certIdentity(certificateDer) {
  const root = readTlv(certificateDer, 0);
  const parts = children(certificateDer, root);
  if (!parts.length) throw new Error('证书格式无效');
  const fields = children(certificateDer, parts[0]);
  const base = fields[0]?.tag === 0xa0 ? 1 : 0;
  if (fields.length < base + 3) throw new Error('证书结构不完整');
  return { serialRaw: rawOf(certificateDer, fields[base]), issuerRaw: rawOf(certificateDer, fields[base + 2]) };
}

/** @param {{content:Buffer,certPem:string,keyPem:string,chainPems?:string[],now?:Date}} options */
function buildCms({ content, certPem, keyPem, chainPems = [], now = new Date() }) {
  const certificate = new crypto.X509Certificate(certPem);
  const certificateDer = Buffer.from(certificate.raw);
  const identity = certIdentity(certificateDer);
  const digest = crypto.createHash('sha256').update(content).digest();
  const digestAlgorithm = derSeq([derOid(OID.sha256), derNull()]);
  const attributes = [
    derSeq([derOid(OID.contentType), derSet([derOid(OID.data)])]),
    derSeq([derOid(OID.messageDigest), derSet([derOctet(digest)])]),
    derSeq([derOid(OID.signingTime), derSet([utcTime(now)])]),
  ].sort((left, right) => Buffer.compare(left, right));
  const attributesContent = Buffer.concat(attributes);
  const attributesSet = derSet(attributesContent);
  const key = crypto.createPrivateKey(String(keyPem).replace(/\\n/g, '\n'));
  let signatureAlgorithm;
  let signature;
  if (key.asymmetricKeyType === 'rsa') {
    signatureAlgorithm = derSeq([derOid(OID.rsaEncryption), derNull()]);
    signature = crypto.sign('sha256', attributesSet, key);
  } else if (key.asymmetricKeyType === 'ec') {
    signatureAlgorithm = derSeq([derOid(OID.ecdsaWithSHA256)]);
    signature = crypto.sign('sha256', attributesSet, { key, dsaEncoding: 'der' });
  } else {
    throw new Error('PDF 签章仅支持 RSA 或 ECDSA 私钥');
  }
  const signerInfo = derSeq([
    derInt(1),
    derSeq([identity.issuerRaw, identity.serialRaw]),
    digestAlgorithm,
    der(0xa0, attributesContent),
    signatureAlgorithm,
    derOctet(signature),
  ]);
  const certificates = [certificateDer];
  for (const pem of chainPems) {
    try {
      const parsed = new crypto.X509Certificate(pem);
      const raw = Buffer.from(parsed.raw);
      if (!certificates.some(existing => existing.equals(raw))) certificates.push(raw);
    } catch { /* 忽略无效的链证书 */ }
  }
  const signedData = derSeq([
    derInt(1),
    derSet([digestAlgorithm]),
    derSeq([derOid(OID.data)]),
    der(0xa0, Buffer.concat(certificates)),
    derSet([signerInfo]),
  ]);
  return derSeq([derOid(OID.signedData), der(0xa0, signedData)]);
}

/** @param {Buffer} derBuffer */
function parseCms(derBuffer) {
  const contentInfo = readTlv(derBuffer, 0);
  if (contentInfo.tag !== 0x30) throw new Error('CMS 顶层结构无效');
  const infoParts = children(derBuffer, contentInfo);
  const explicit = infoParts.find((node, index) => index > 0 && node.tag === 0xa0);
  if (!explicit) throw new Error('CMS 缺少 SignedData');
  const signedData = readTlv(derBuffer, explicit.start);
  const dataParts = children(derBuffer, signedData);
  const certificatesNode = dataParts.find(node => node.tag === 0xa0);
  const signerInfosNode = dataParts[dataParts.length - 1];
  const certificates = [];
  if (certificatesNode) {
    for (let offset = certificatesNode.start; offset < certificatesNode.end;) {
      const node = readTlv(derBuffer, offset);
      certificates.push(derBuffer.subarray(node.offset, node.end));
      offset = node.next;
    }
  }
  const signerInfos = children(derBuffer, signerInfosNode).map(node => {
    const parts = children(derBuffer, node);
    const sid = children(derBuffer, parts[1]);
    const issuerRaw = rawOf(derBuffer, sid[0]);
    const serialHex = intContent(derBuffer, sid[1]);
    const digestAlgorithmOid = readOid(derBuffer, children(derBuffer, parts[2])[0]);
    let index = 3;
    let signedAttrs = null;
    if (parts[index] && parts[index].tag === 0xa0) { signedAttrs = parts[index]; index++; }
    const signatureAlgorithmOid = readOid(derBuffer, children(derBuffer, parts[index])[0]);
    index++;
    const signature = derBuffer.subarray(parts[index].start, parts[index].end);
    const attributes = {};
    if (signedAttrs) {
      for (const attribute of children(derBuffer, signedAttrs)) {
        const attributeParts = children(derBuffer, attribute);
        if (attributeParts.length < 2) continue;
        const oid = readOid(derBuffer, attributeParts[0]);
        const values = children(derBuffer, attributeParts[1]);
        const value = values[0];
        if (!value) continue;
        if (oid === OID.messageDigest && value.tag === 0x04) {
          attributes.messageDigest = derBuffer.subarray(value.start, value.end);
        } else if (oid === OID.contentType && value.tag === 0x06) {
          attributes.contentType = readOid(derBuffer, value);
        } else if (oid === OID.signingTime) {
          attributes.signingTime = derBuffer.subarray(value.start, value.end).toString('ascii');
        }
      }
    }
    let signedAttrsDer = null;
    if (signedAttrs) {
      signedAttrsDer = Buffer.from(derBuffer.subarray(signedAttrs.offset, signedAttrs.end));
      signedAttrsDer[0] = 0x31;
    }
    return { issuerRaw, serialHex, digestAlgorithmOid, signatureAlgorithmOid, signature, attributes, signedAttrsDer };
  });
  return { certificates, signerInfos };
}

function safeVerifyCertificate(/** @type {crypto.X509Certificate} */ child, /** @type {crypto.X509Certificate} */ issuer) {
  try { return child.checkIssued(issuer) && child.verify(issuer.publicKey); } catch { return false; }
}

/** @param {Buffer} cmsBuffer @param {Buffer} signedContent @param {{caPems?:string[],now?:Date}} [options] */
function verifyCms(cmsBuffer, signedContent, options = {}) {
  const errors = [];
  let parsed;
  try { parsed = parseCms(cmsBuffer); } catch (error) {
    return { valid: false, digestValid: false, signatureValid: false, certificateValid: false, chainValid: false,
      errors: ['CMS 解析失败：' + (error instanceof Error ? error.message : String(error))] };
  }
  if (!parsed.signerInfos.length) {
    return { valid: false, digestValid: false, signatureValid: false, certificateValid: false, chainValid: false, errors: ['缺少签名者信息'] };
  }
  const info = parsed.signerInfos[0];
  const signerRaws = parsed.certificates.map(raw => ({ raw, cert: new crypto.X509Certificate(raw) }));
  let signer = null;
  for (const entry of signerRaws) {
    try {
      const identity = certIdentity(entry.raw);
      if (certSerialHex(entry.raw) === info.serialHex && identity.issuerRaw.equals(info.issuerRaw)) {
        signer = entry.cert;
        break;
      }
    } catch { /* 跳过无法解析的证书 */ }
  }
  if (!signer) {
    return { valid: false, digestValid: false, signatureValid: false, certificateValid: false, chainValid: false, errors: ['未找到与签名者匹配的证书'] };
  }
  const hashName = HASHES[info.digestAlgorithmOid] || 'sha256';
  const digestValid = !!info.attributes.messageDigest &&
    info.attributes.messageDigest.equals(crypto.createHash(hashName).update(signedContent).digest());
  if (!digestValid) errors.push('内容摘要不一致');
  let signatureValid = false;
  const dataToVerify = info.signedAttrsDer || signedContent;
  try {
    if (RSA_SIG_OIDS.has(info.signatureAlgorithmOid)) {
      signatureValid = crypto.verify(hashName, dataToVerify, signer.publicKey, info.signature);
    } else if (EC_SIG_OIDS.has(info.signatureAlgorithmOid)) {
      signatureValid = crypto.verify(hashName, dataToVerify, { key: signer.publicKey, dsaEncoding: 'der' }, info.signature);
    } else if (info.signatureAlgorithmOid === '1.3.101.112') {
      signatureValid = crypto.verify(null, dataToVerify, signer.publicKey, info.signature);
    }
  } catch { signatureValid = false; }
  if (!signatureValid) errors.push('数字签名校验失败');
  const now = options.now ? new Date(options.now) : new Date();
  let certificateValid = true;
  const checkValidity = (/** @type {crypto.X509Certificate} */ cert, /** @type {string} */ label) => {
    const from = new Date(cert.validFrom);
    const to = new Date(cert.validTo);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || now < from || now > to) {
      errors.push(label + '证书不在有效期内');
      return false;
    }
    return true;
  };
  certificateValid = checkValidity(signer, '签名者');
  const pool = signerRaws.map(entry => entry.cert).filter(cert => cert !== signer);
  const trusted = [];
  for (const pem of options.caPems || []) {
    try { trusted.push(new crypto.X509Certificate(pem)); } catch { errors.push('受信任根证书无法解析'); }
  }
  const trustedKeys = new Set(trusted.map(cert => Buffer.from(cert.raw).toString('hex')));
  const chain = [signer];
  let trustedChain = trustedKeys.has(Buffer.from(signer.raw).toString('hex'));
  let current = signer;
  for (let depth = 0; !trustedChain && depth < 8; depth++) {
    const issuer = pool.find(candidate => candidate !== current && safeVerifyCertificate(current, candidate));
    if (!issuer) break;
    chain.push(issuer);
    certificateValid = checkValidity(issuer, '签发者') && certificateValid;
    if (trustedKeys.has(Buffer.from(issuer.raw).toString('hex'))) { trustedChain = true; break; }
    if (safeVerifyCertificate(issuer, issuer)) break;
    current = issuer;
  }
  if (!trustedChain) errors.push(trusted.length ? '证书链未连接到受信任根证书' : '未配置受信任根证书');
  for (const cert of chain.slice(1)) {
    if (!cert.ca) errors.push('签发者证书不是 CA 证书');
  }
  const chainValid = trustedChain && certificateValid;
  const valid = digestValid && signatureValid && certificateValid && trustedChain && errors.length === 0;
  const describe = (/** @type {crypto.X509Certificate} */ cert) => ({
    subject: cert.subject.replace(/\n/g, ', '), issuer: cert.issuer.replace(/\n/g, ', '),
    serialNumber: cert.serialNumber, validFrom: cert.validFrom, validTo: cert.validTo,
    fingerprint256: cert.fingerprint256,
  });
  return {
    valid, digestValid, signatureValid, certificateValid, chainValid, trusted: trustedChain,
    signer: describe(signer), chain: chain.map(describe),
    signingTime: info.attributes.signingTime || '', errors: [...new Set(errors)],
  };
}

// certIdentity 需要保留 serial 节点的原始内容以便匹配；补充一个内部辅助：
/** @param {Buffer} certificateDer */
function certSerialHex(certificateDer) {
  const root = readTlv(certificateDer, 0);
  const parts = children(certificateDer, root);
  const fields = children(certificateDer, parts[0]);
  const base = fields[0]?.tag === 0xa0 ? 1 : 0;
  return intContent(certificateDer, fields[base]);
}

// 修正 verifyCms 的证书匹配（保留上面实现，使用 serial 内容十六进制与签发者原始 Name 比对）
/** @param {string} text @param {number} startxref */
function parseXref(text, startxref) {
  if (text.slice(startxref, startxref + 4) !== 'xref') throw new Error('仅支持经典 xref 表的 PDF');
  const lines = text.slice(startxref).split(/\r?\n/);
  const offsets = new Map();
  let index = 1;
  while (index < lines.length && lines[index].trim() !== 'trailer') {
    const header = lines[index].trim().match(/^(\d+)\s+(\d+)$/);
    if (!header) { index++; continue; }
    let id = Number(header[1]);
    const count = Number(header[2]);
    index++;
    for (let k = 0; k < count; k++, index++, id++) {
      const entry = (lines[index] || '').trim().match(/^(\d{1,10})\s+(\d{1,5})\s+([nf])$/);
      if (entry && entry[3] === 'n') offsets.set(id, { offset: Number(entry[1]), gen: Number(entry[2]) });
    }
  }
  return offsets;
}

/** @param {string} text @param {number} offset */
function readObjectAt(text, offset) {
  const match = text.slice(offset).match(/^(\d+)\s+(\d+)\s+obj\b/);
  if (!match) return null;
  let cursor = offset + match[0].length;
  while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
  if (!text.startsWith('<<', cursor)) return null;
  let depth = 0;
  let end = cursor;
  while (end < text.length) {
    if (text.startsWith('<<', end)) { depth++; end += 2; }
    else if (text.startsWith('>>', end)) { depth--; end += 2; if (!depth) break; }
    else end++;
  }
  if (depth) return null;
  return { id: Number(match[1]), gen: Number(match[2]), dict: text.slice(cursor, end) };
}

/** @param {string} dict @param {number} widgetId */
function addPageAnnotation(dict, widgetId) {
  const reference = widgetId + ' 0 R';
  const inner = dict.slice(0, -2);
  const existing = inner.match(/\/Annots\s*\[([\s\S]*?)\]/);
  if (existing) {
    const items = existing[1].trim();
    return inner.replace(existing[0], '/Annots [' + (items ? items + ' ' : '') + reference + '] ') + '>>';
  }
  return inner + ' /Annots [' + reference + '] >>';
}

/** @param {string} dict @param {number} widgetId */
function addCatalogAcroForm(dict, widgetId) {
  const reference = widgetId + ' 0 R';
  const fieldsPattern = /(\/AcroForm\s*<<[\s\S]*?\/Fields\s*\[)([\s\S]*?)(\])/;
  if (fieldsPattern.test(dict)) {
    return dict.replace(fieldsPattern, (all, head, body, tail) => head + (body.trim() ? body.trim() + ' ' : '') + reference + tail);
  }
  if (/\/AcroForm\s*<</.test(dict)) {
    return dict.replace(/\/AcroForm\s*<</, '/AcroForm << /Fields [' + reference + '] /SigFlags 3 ');
  }
  return dict.slice(0, -2) + ' /AcroForm << /Fields [' + reference + '] /SigFlags 3 ' +
    '/DR <</Font <</Helv <</Type /Font /Subtype /Type1 /BaseFont /Helvetica>>>>>> /DA (/Helv 0 Tf 0 g) >> >>';
}

/** @param {Buffer} input
 *  @param {{certPem:string,keyPem:string,chainPems?:string[],name?:string,reason?:string,location?:string,now?:Date}} options */
function signPdf(input, options) {
  if (!Buffer.isBuffer(input)) input = Buffer.from(input);
  if (!options || !options.certPem || !options.keyPem) throw new Error('缺少 PDF 签章证书或私钥');
  const text = input.toString('latin1');
  const markers = [...text.matchAll(/startxref\s+(\d+)\s+%%EOF/g)];
  if (!markers.length) throw new Error('PDF 缺少 startxref，无法签章');
  const prevXref = Number(markers[markers.length - 1][1]);
  const tail = text.slice(prevXref);
  const trailerMatch = tail.match(/trailer\s*<<([\s\S]*?)>>\s*startxref/);
  if (!trailerMatch) throw new Error('PDF trailer 解析失败');
  const trailer = trailerMatch[1];
  const rootMatch = trailer.match(/\/Root\s+(\d+)\s+(\d+)\s+R/);
  if (!rootMatch) throw new Error('PDF trailer 缺少 Root');
  const sizeMatch = trailer.match(/\/Size\s+(\d+)/);
  const infoMatch = trailer.match(/\/Info\s+(\d+)\s+(\d+)\s+R/);
  const idMatch = trailer.match(/\/ID\s*(\[[^\]]*\])/);
  const offsets = parseXref(text, prevXref);
  let page = null;
  let catalog = null;
  let maxId = 0;
  for (const [id, entry] of offsets) {
    if (id > maxId) maxId = id;
    const object = readObjectAt(text, entry.offset);
    if (!object || !object.dict) continue;
    if (id === Number(rootMatch[1])) catalog = object;
    if (!page && /\/Type\s*\/Page\b(?!s)/.test(object.dict)) page = object;
  }
  if (!page) throw new Error('PDF 中未找到页面对象');
  if (!catalog) throw new Error('PDF 中未找到目录对象');
  const nextId = Math.max(Number(sizeMatch ? sizeMatch[1] : 0), maxId + 1);
  const sigId = nextId;
  const widgetId = nextId + 1;
  const newSize = nextId + 2;
  const pageId = page.id;
  const pageGen = page.gen;
  const rootId = catalog.id;
  const rootGen = catalog.gen;
  const pageDict = addPageAnnotation(page.dict, widgetId);
  const catalogDict = addCatalogAcroForm(catalog.dict, widgetId);
  const now = options.now instanceof Date ? options.now : new Date();
  const name = options.name || 'SafeOffice';
  const zeroHex = '0'.repeat(MAX_SIGNATURE_HEX);
  const rangeDummy = '[0 1111111111 2222222222 3333333333]';
  const sigObject = sigId + ' 0 obj\n<<\n/Type /Sig\n/Filter /Adobe.PPKLite\n/SubFilter /adbe.pkcs7.detached\n' +
    '/ByteRange ' + rangeDummy + '\n/Contents <' + zeroHex + '>\n' +
    '/Name ' + pdfString(name) + '\n/M (' + pdfDate(now) + ')\n' +
    '/Reason ' + pdfString(options.reason || '') + '\n/Location ' + pdfString(options.location || '') + '\n>>\nendobj\n';
  const widgetObject = widgetId + ' 0 obj\n<<\n/Type /Annot /Subtype /Widget /FT /Sig /DA (/Helv 0 Tf 0 g) /T ' +
    pdfString('SafeOfficeSignature' + sigId) + ' /F 132\n/Rect [330 42 560 96]\n/P ' + pageId + ' ' + pageGen + ' R\n/V ' + sigId + ' 0 R\n>>\nendobj\n';
  const pageObject = pageId + ' ' + pageGen + ' obj\n' + pageDict + '\nendobj\n';
  const catalogObject = rootId + ' ' + rootGen + ' obj\n' + catalogDict + '\nendobj\n';
  let prefix = text;
  if (!prefix.endsWith('\n')) prefix += '\n';
  /** @type {Array<[number,string]>} */
  const objects = [[sigId, sigObject], [widgetId, widgetObject], [pageId, pageObject], [rootId, catalogObject]];
  let cursor = prefix.length;
  const entryOffsets = new Map();
  for (const [id, objectText] of objects) {
    entryOffsets.set(id, cursor);
    cursor += objectText.length;
  }
  const xrefStart = cursor;
  const sortedIds = [...entryOffsets.keys()].sort((a, b) => a - b);
  let xrefText = 'xref\n';
  for (let i = 0; i < sortedIds.length;) {
    const start = sortedIds[i];
    let end = start;
    while (i + 1 < sortedIds.length && sortedIds[i + 1] === end + 1) { i++; end++; }
    xrefText += start + ' ' + (end - start + 1) + '\n';
    for (let id = start; id <= end; id++) {
      xrefText += String(entryOffsets.get(id)).padStart(10, '0') + ' 00000 n \n';
    }
    i++;
  }
  const trailerText = 'trailer\n<< /Size ' + newSize + ' /Root ' + rootId + ' ' + rootGen + ' R' +
    (infoMatch ? ' /Info ' + infoMatch[1] + ' ' + infoMatch[2] + ' R' : '') +
    ' /Prev ' + prevXref + (idMatch ? ' /ID ' + idMatch[1] : '') + ' >>\nstartxref\n' + xrefStart + '\n%%EOF\n';
  let full = prefix + objects.map(([, objectText]) => objectText).join('') + xrefText + trailerText;
  const contentMarker = '<' + zeroHex + '>';
  const contentIndex = full.indexOf(contentMarker, prefix.length);
  if (contentIndex < 0) throw new Error('PDF 签章占位符缺失');
  const len1 = contentIndex;
  const start2 = contentIndex + contentMarker.length;
  const len2 = full.length - start2;
  if (len1 >= 1e10 || start2 >= 1e10 || len2 >= 1e10) throw new Error('PDF 文件过大，超过签章偏移上限');
  const rangeIndex = full.indexOf(rangeDummy, prefix.length);
  if (rangeIndex < 0) throw new Error('PDF ByteRange 占位符缺失');
  const rangeText = '[0 ' + String(len1).padStart(10, '0') + ' ' + String(start2).padStart(10, '0') + ' ' + String(len2).padStart(10, '0') + ']';
  full = full.slice(0, rangeIndex) + rangeText + full.slice(rangeIndex + rangeDummy.length);
  const buffer = Buffer.from(full, 'latin1');
  const signedContent = Buffer.concat([buffer.subarray(0, len1), buffer.subarray(start2, start2 + len2)]);
  const cms = buildCms({ content: signedContent, certPem: options.certPem, keyPem: options.keyPem,
    chainPems: options.chainPems || [], now });
  let hex = cms.toString('hex').toUpperCase();
  if (hex.length > MAX_SIGNATURE_HEX) throw new Error('签章数据超过预留长度，请检查证书链');
  hex = hex.padEnd(MAX_SIGNATURE_HEX, '0');
  buffer.write(hex, contentIndex + 1, 'latin1');
  return buffer;
}

/** @param {Buffer} input @param {{caPems?:string[],now?:Date}} [options] */
function verifyPdf(input, options = {}) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const text = buffer.toString('latin1');
  const signatures = [];
  const errors = [];
  const pattern = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g;
  let match;
  while ((match = pattern.exec(text))) {
    const a = Number(match[1]), b = Number(match[2]), c = Number(match[3]), d = Number(match[4]);
    if (a !== 0 || b <= 0 || c < b || c + d > buffer.length) { errors.push('ByteRange 无效'); continue; }
    const objectHeaders = [...text.slice(0, match.index).matchAll(/\d+\s+\d+\s+obj/g)];
    const objectStart = objectHeaders.length ? objectHeaders[objectHeaders.length - 1].index : 0;
    const objectEnd = text.indexOf('endobj', match.index);
    const objectText = text.slice(objectStart, objectEnd < 0 ? text.length : objectEnd + 6);
    const contentMatch = objectText.match(/\/Contents\s*<([0-9A-Fa-f\s]+)>/);
    if (!contentMatch) { errors.push('签名对象缺少 Contents'); continue; }
    const hex = contentMatch[1].replace(/\s+/g, '');
    if (!hex || hex.length % 2) { errors.push('Contents 十六进制无效'); continue; }
    const hexOffset = objectText.indexOf(contentMatch[0]) + contentMatch[0].indexOf('<') + 1;
    const hexStart = objectStart + hexOffset;
    const hexEnd = hexStart + hex.length;
    if (hexStart < a + b || hexEnd > c) { errors.push('ByteRange 未覆盖签名值'); continue; }
    const signedContent = Buffer.concat([buffer.subarray(a, a + b), buffer.subarray(c, c + d)]);
    const result = verifyCms(Buffer.from(hex, 'hex'), signedContent, options);
    signatures.push({ ...result, byteRange: [a, b, c, d], contentsOffset: hexStart });
  }
  if (!signatures.length) {
    const list = errors.length ? errors : ['PDF 中未找到数字签名'];
    return { valid: false, digestValid: false, signatureValid: false, certificateValid: false, chainValid: false,
      trusted: false, signer: null, chain: [], signingTime: '', signatures: [], errors: list };
  }
  const primary = signatures[0];
  const valid = signatures.every(item => item.valid) && errors.length === 0;
  return { ...primary, valid, errors: [...new Set([...(primary.errors || []), ...errors])], signatures };
}

function readEnvPem(/** @type {Record<string,string|undefined>} */ env, /** @type {string} */ name) {
  const value = env[name];
  if (!value) return '';
  const trimmed = String(value).trim();
  if (trimmed.includes('-----BEGIN')) return trimmed.replace(/\\n/g, '\n');
  return fs.readFileSync(path.resolve(trimmed), 'utf8');
}

function splitPems(/** @type {string} */ text) {
  return String(text || '').match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || [];
}

function loadSigner(/** @type {Record<string,string|undefined>} */ env = process.env) {
  try {
    const certPem = readEnvPem(env, 'SAFE_OFFICE_PDF_SIGN_CERT');
    const keyPem = readEnvPem(env, 'SAFE_OFFICE_PDF_SIGN_KEY');
    if (!certPem || !keyPem) return null;
    const certificate = new crypto.X509Certificate(certPem);
    const chainPems = splitPems(readEnvPem(env, 'SAFE_OFFICE_PDF_SIGN_CHAIN'));
    return {
      certPem, keyPem, chainPems,
      subject: certificate.subject.replace(/\n/g, ', '),
      issuer: certificate.issuer.replace(/\n/g, ', '),
      serialNumber: certificate.serialNumber,
      validFrom: certificate.validFrom,
      validTo: certificate.validTo,
    };
  } catch { return null; }
}

function loadTrust(/** @type {Record<string,string|undefined>} */ env = process.env) {
  try {
    const caPem = readEnvPem(env, 'SAFE_OFFICE_PDF_SIGN_CA');
    if (caPem) return splitPems(caPem);
    const certPem = readEnvPem(env, 'SAFE_OFFICE_PDF_SIGN_CERT');
    if (certPem) {
      const candidate = splitPems(certPem)[0];
      if (candidate) {
        const certificate = new crypto.X509Certificate(candidate);
        if (certificate.checkIssued(certificate) && certificate.verify(certificate.publicKey)) return [candidate];
      }
    }
  } catch { /* 配置无效按未受信任处理 */ }
  return [];
}

function signerInfo(/** @type {Record<string,string|undefined>} */ env = process.env) {
  const signer = loadSigner(env);
  return signer
    ? { configured: true, subject: signer.subject, issuer: signer.issuer, serialNumber: signer.serialNumber,
      validFrom: signer.validFrom, validTo: signer.validTo, chainCount: signer.chainPems.length }
    : { configured: false };
}

module.exports = { signPdf, verifyPdf, loadSigner, loadTrust, signerInfo };
