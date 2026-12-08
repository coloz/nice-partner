import { createPrivateKey, generateKeyPairSync, randomBytes, X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import forge from 'node-forge';

export function certificateHosts(extra = []) {
  const addresses = Object.values(networkInterfaces()).flat().filter(item => item && !item.internal &&
    item.family === 'IPv4').map(item => item.address);
  const hosts = [...new Set(['localhost','127.0.0.1','::1',hostname(),...addresses,...extra])];
  for (const host of hosts) {
    if (!isIP(host) && !/^(?=.{1,253}$)[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(host))
      throw new Error('无效的 TLS 主机名或 IP 地址。');
  }
  return hosts;
}

function rsa() {
  const keys = generateKeyPairSync('rsa', { modulusLength:2048,
    privateKeyEncoding:{type:'pkcs1',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'} });
  return { pem:keys.privateKey, key:forge.pki.privateKeyFromPem(keys.privateKey),
    publicKey:forge.pki.publicKeyFromPem(keys.publicKey) };
}
function createCertificate(commonName,publicKey,days) {
  const cert = forge.pki.createCertificate();
  cert.serialNumber = '01' + randomBytes(15).toString('hex');
  cert.publicKey = publicKey;
  cert.validity.notBefore = new Date(Date.now() - 600000);
  cert.validity.notAfter = new Date(Date.now() + days * 86400000);
  cert.setSubject([{name:'commonName',value:commonName}]);
  return cert;
}

export function loadTLS(directory, hosts = certificateHosts()) {
  mkdirSync(directory,{recursive:true,mode:0o700});
  const path = name => join(directory,name);
  const read = name => readFileSync(path(name),'utf8');
  const write = (name,data) => {
    const temp = path(name + '.' + randomBytes(6).toString('hex') + '.tmp');
    writeFileSync(temp,data,{mode:0o600,flag:'wx'}); renameSync(temp,path(name));
  };
  const reusable = () => {
    if (!['server.pem','server-key.pem','ca.pem'].every(name => existsSync(path(name)))) return null;
    const cert = read('server.pem'), key = read('server-key.pem'), ca = read('ca.pem');
    const leaf = new X509Certificate(cert), root = new X509Certificate(ca);
    if (Date.parse(leaf.validTo) <= Date.now() + 86400000 || Date.parse(root.validTo) <= Date.now() + 86400000 ||
        !leaf.verify(root.publicKey) || !leaf.checkPrivateKey(createPrivateKey(key))) return null;
    if (!hosts.every(host => isIP(host) ? leaf.checkIP(host) : leaf.checkHost(host))) return null;
    return {cert,key,ca};
  };
  const existing = reusable();
  if (existing) return existing;
  // SQLite's OS-backed lock is released automatically if a cert-writing
  // process dies. After waiting, recheck for an already renewed certificate.
  const lock = new DatabaseSync(path('.tls-init.sqlite'));
  try {
    lock.exec('PRAGMA busy_timeout=15000; BEGIN IMMEDIATE');
    const reused = reusable(); if (reused) return reused;
    let ca, signingKey;
    if (!existsSync(path('ca.pem'))) {
      const keys = existsSync(path('ca-key.pem')) ? null : rsa();
      if (keys) write('ca-key.pem',keys.pem);
      signingKey = keys?.key ?? forge.pki.privateKeyFromPem(read('ca-key.pem'));
      ca = createCertificate('Nice Partner Local CA',forge.pki.setRsaPublicKey(signingKey.n,signingKey.e),3650);
      ca.setIssuer(ca.subject.attributes);
      ca.setExtensions([{name:'basicConstraints',cA:true,critical:true},{name:'keyUsage',keyCertSign:true,cRLSign:true,critical:true}]);
      ca.sign(signingKey,forge.md.sha256.create());
      write('ca.pem',forge.pki.certificateToPem(ca));
    } else {
      if (!existsSync(path('ca-key.pem'))) throw new Error('现有 CA 缺少签发新主机证书的私钥，请使用原证书覆盖的地址或选择新的数据目录并重新配置信任。');
      ca = forge.pki.certificateFromPem(read('ca.pem')); signingKey = forge.pki.privateKeyFromPem(read('ca-key.pem'));
      if (ca.publicKey.n.compareTo(signingKey.n) !== 0 || ca.validity.notAfter <= new Date(Date.now()+86400000))
        throw new Error('现有 CA 私钥或有效期异常，请检查数据目录。');
    }
    const keys = rsa(), leaf = createCertificate('Nice Partner Service',keys.publicKey,365);
    leaf.validity.notAfter = new Date(Math.min(+leaf.validity.notAfter,+ca.validity.notAfter));
    leaf.setIssuer(ca.subject.attributes);
    leaf.setExtensions([{name:'basicConstraints',cA:false,critical:true},
      {name:'keyUsage',digitalSignature:true,keyEncipherment:true,critical:true},{name:'extKeyUsage',serverAuth:true},
      {name:'subjectAltName',altNames:hosts.map(host => isIP(host) ? {type:7,ip:host} : {type:2,value:host})}]);
    leaf.sign(signingKey,forge.md.sha256.create());
    write('server-key.pem',keys.pem); write('server.pem',forge.pki.certificateToPem(leaf));
    return {cert:read('server.pem'),key:keys.pem,ca:read('ca.pem')};
  } finally { lock.close(); }
}
