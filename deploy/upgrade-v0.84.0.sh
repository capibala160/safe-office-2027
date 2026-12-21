#!/usr/bin/env bash
# 安全智慧办公 v0.84.0 服务器升级脚本（在 101.132.160.81 上以 root 执行；从 v0.81.0 直接升级，含 v0.82.0–v0.83.0 会议中心与 v0.84.0 智能监控中心）
# 流程：校验发布包 → 停容器并备份 → 解压新版本 → 重建两套镜像 → 启动 → 健康与数据验证
# 用法：bash upgrade-v0.84.0.sh
set -euo pipefail
cd /opt/safe-office
PKG=safe-office-0.84.0-20261221.tar.gz

echo "== 1/7 校验发布包 sha256"
sha256sum -c "${PKG}.sha256"

TS=$(date +%Y%m%d-%H%M%S)
BK=/root/safe-office-backup/pre-v0840-${TS}
mkdir -p "$BK"
echo "$BK" > /root/safe-office-backup/.last-pre-v0840
echo "== 2/7 停容器并备份到 $BK"
docker compose stop console
docker compose -f docker-compose.enterprise.yml stop console-enterprise
tar czf "$BK/data-public.tgz" prototype/data
tar czf "$BK/data-enterprise.tgz" prototype/data-enterprise
cp prototype/config.env enterprise.env Dockerfile docker-compose.yml docker-compose.enterprise.yml .dockerignore MANIFEST.json "$PKG" "${PKG}.sha256" "$BK"/
docker images --format '{{.Repository}}:{{.Tag}} {{.ID}}' > "$BK/images.txt"
docker tag "$(docker inspect safe-office-console-1 --format '{{.Image}}')" "safe-office-console:pre0840-${TS}"
docker tag "$(docker inspect safe-office-enterprise --format '{{.Image}}')" "safe-office-console-enterprise:pre0840-${TS}"
sha256sum prototype/data/users.json prototype/data/operations.db prototype/data/documents.db \
  prototype/data-enterprise/users.json prototype/data-enterprise/operations.db \
  prototype/data-enterprise/approval-policies.json prototype/data-enterprise/documents.db > "$BK/data.sha256"

echo "== 3/7 解压新版本到 /opt/safe-office"
tar xzf "$PKG" -C /opt/safe-office
cat MANIFEST.json

echo "== 4/7 构建公网与企业镜像（可能需要数分钟）"
docker compose build \
  --build-arg ALPINE_MIRROR=mirrors.tuna.tsinghua.edu.cn \
  --build-arg NPM_REGISTRY=https://registry.npmmirror.com
docker compose -f docker-compose.enterprise.yml build \
  --build-arg ALPINE_MIRROR=mirrors.tuna.tsinghua.edu.cn \
  --build-arg NPM_REGISTRY=https://registry.npmmirror.com console-enterprise

echo "== 5/7 启动前数据保留核对（应全部 OK）"
sha256sum -c "$BK/data.sha256"

echo "== 6/7 启动容器并等待健康检查"
docker compose up -d
docker compose -f docker-compose.enterprise.yml up -d --no-deps console-enterprise
for i in $(seq 1 30); do
  H1=$(docker inspect -f '{{.State.Health.Status}}' safe-office-console-1 2>/dev/null || echo starting)
  H2=$(docker inspect -f '{{.State.Health.Status}}' safe-office-enterprise 2>/dev/null || echo starting)
  if [ "$H1" = "healthy" ] && [ "$H2" = "healthy" ]; then break; fi
  sleep 3
done

echo "== 7/7 验证"
docker ps --format '{{.Names}} | {{.Image}} | {{.Status}} | {{.Ports}}'
echo -n "public  :7812  "; curl -s http://127.0.0.1:7812/api/health; echo
echo -n "enterp  :7813  "; curl -s http://127.0.0.1:7813/api/health; echo
echo -n "HTTPS sslip.io "; curl -sk --resolve 101-132-160-81.sslip.io:443:127.0.0.1 https://101-132-160-81.sslip.io/api/health; echo
echo -n "HTTPS nip.io   "; curl -sk --resolve 101.132.160.81.nip.io:443:127.0.0.1 https://101.132.160.81.nip.io/api/health; echo
for host in 101-132-160-81.sslip.io 101.132.160.81.nip.io; do
  echo -n "$host login="; curl -sk -o /dev/null -w '%{http_code}' --resolve $host:443:127.0.0.1 https://$host/login.html
  echo -n " root="; curl -sk -o /dev/null -w '%{http_code}' --resolve $host:443:127.0.0.1 https://$host/
  echo -n " http80="; curl -s -o /dev/null -w '%{http_code}' -H "Host: $host" http://127.0.0.1/; echo
done
echo "-- 数据保留复核（应全部 OK；operations.db 启动后自动迁移可能变化，属预期；会议媒体库 data/meeting-media.db* 首次使用时才生成）"
grep -E 'users\.json|approval-policies\.json|documents\.db' "$BK/data.sha256" | sha256sum -c - || true
echo "-- 启动日志摘要"
docker logs --tail 10 safe-office-console-1 2>&1 | sed -n '1,10p'
docker logs --tail 10 safe-office-enterprise 2>&1 | sed -n '1,10p'
echo "DONE 备份目录：$BK"
