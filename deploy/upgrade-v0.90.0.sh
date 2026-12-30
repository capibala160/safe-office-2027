#!/usr/bin/env bash
# 安全智慧办公 v0.90.0 公网实例升级脚本（在 101.132.160.81 上以 root 执行）
# 本次升级公网实例 safe-office-console-1（127.0.0.1:7812）：v0.89.0 → v0.90.0；
# 企业隔离实例（7813）保持 v0.88.0 不动（按需另用同一发布包重建 console-enterprise）。
# 流程：校验发布包 → 停公网容器并备份 → 解压新版本 → 重建公网镜像 → 启动 → 健康与数据验证
# 用法：bash upgrade-v0.90.0.sh
set -euo pipefail
cd /opt/safe-office
PKG=safe-office-0.90.0-20261230.tar.gz

echo "== 1/7 校验发布包 sha256"
sha256sum -c "${PKG}.sha256"

TS=$(date +%Y%m%d-%H%M%S)
BK=/root/safe-office-backup/pre-v0900-${TS}
mkdir -p "$BK"
echo "$BK" > /root/safe-office-backup/.last-pre-v0900
echo "== 2/7 停公网容器并备份到 $BK"
docker compose stop console
tar czf "$BK/data-public.tgz" prototype/data
cp prototype/config.env Dockerfile docker-compose.yml .dockerignore MANIFEST.json "$PKG" "${PKG}.sha256" "$BK"/
docker images --format '{{.Repository}}:{{.Tag}} {{.ID}}' > "$BK/images.txt"
docker tag "$(docker inspect safe-office-console-1 --format '{{.Image}}')" "safe-office-console:pre0900-${TS}"
sha256sum prototype/data/users.json prototype/data/operations.db prototype/data/documents.db > "$BK/data.sha256"

echo "== 3/7 解压新版本到 /opt/safe-office"
tar xzf "$PKG" -C /opt/safe-office
cat MANIFEST.json

echo "== 4/7 构建公网镜像（可能需要数分钟）"
docker compose build \
  --build-arg ALPINE_MIRROR=mirrors.tuna.tsinghua.edu.cn \
  --build-arg NPM_REGISTRY=https://registry.npmmirror.com

echo "== 5/7 启动前数据保留核对（应全部 OK）"
sha256sum -c "$BK/data.sha256"

echo "== 6/7 启动容器并等待健康检查"
docker compose up -d
for i in $(seq 1 40); do
  H1=$(docker inspect -f '{{.State.Health.Status}}' safe-office-console-1 2>/dev/null || echo starting)
  if [ "$H1" = "healthy" ]; then break; fi
  sleep 3
done

echo "== 7/7 验证"
docker ps --format '{{.Names}} | {{.Image}} | {{.Status}} | {{.Ports}}'
echo -n "public  :7812  "; curl -s http://127.0.0.1:7812/api/health; echo
echo -n "enterp  :7813 (未改) "; curl -s http://127.0.0.1:7813/api/health; echo
echo -n "HTTPS sslip.io "; curl -sk --resolve 101-132-160-81.sslip.io:443:127.0.0.1 https://101-132-160-81.sslip.io/api/health; echo
echo -n "HTTPS nip.io  (未改) "; curl -sk --resolve 101.132.160.81.nip.io:443:127.0.0.1 https://101.132.160.81.nip.io/api/health; echo
for host in 101-132-160-81.sslip.io; do
  echo -n "$host login="; curl -sk -o /dev/null -w '%{http_code}' --resolve $host:443:127.0.0.1 https://$host/login.html
  echo -n " root="; curl -sk -o /dev/null -w '%{http_code}' --resolve $host:443:127.0.0.1 https://$host/
  echo -n " http80="; curl -s -o /dev/null -w '%{http_code}' -H "Host: $host" http://127.0.0.1/; echo
done
echo "-- 数据保留复核（应全部 OK；operations.db 启动后自动迁移可能变化，属预期）"
grep -E 'users\.json|documents\.db' "$BK/data.sha256" | sha256sum -c - || true
echo "-- 启动日志摘要"
docker logs --tail 10 safe-office-console-1 2>&1 | sed -n '1,10p'
echo "DONE 备份目录：$BK"
