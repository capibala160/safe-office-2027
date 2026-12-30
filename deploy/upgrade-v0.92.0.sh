#!/usr/bin/env bash
# 安全智慧办公 v0.92.0 双实例升级脚本（在 101.132.160.81 上以 root 执行）
# 升级公网实例 safe-office-console-1（127.0.0.1:7812）与企业隔离实例 safe-office-enterprise（127.0.0.1:7813）：
#   v0.91.0 → v0.92.0（指定采购合同智能会审）
# 流程：校验发布包 → 停容器并备份 → 解压新版本 → 重建两套镜像 → 启动前数据核对 → 启动并等待健康 → 验证
# 失败自动回滚到升级前镜像（pre0920-<TS>）。用法：bash upgrade-v0.92.0.sh
set -euo pipefail
cd /opt/safe-office
PKG=safe-office-0.92.0-20261230.tar.gz

echo "== 1/8 校验发布包 sha256"
sha256sum -c "${PKG}.sha256"

TS=$(date +%Y%m%d-%H%M%S)
BK=/root/safe-office-backup/pre-v0920-${TS}
mkdir -p "$BK"
echo "$BK" > /root/safe-office-backup/.last-pre-v0920
echo "== 2/8 备份并标记回滚镜像（$BK）"
cp prototype/config.env enterprise.env Dockerfile docker-compose.yml docker-compose.enterprise.yml .dockerignore MANIFEST.json "$PKG" "${PKG}.sha256" "$BK"/
docker images --format '{{.Repository}}:{{.Tag}} {{.ID}}' > "$BK/images.txt"
docker tag "$(docker inspect safe-office-console-1 --format '{{.Image}}')" "safe-office-console:pre0920-${TS}"
docker tag "$(docker inspect safe-office-enterprise --format '{{.Image}}')" "safe-office-console-enterprise:pre0920-${TS}"
sha256sum prototype/data/users.json prototype/data/operations.db prototype/data/documents.db \
  prototype/data-enterprise/users.json prototype/data-enterprise/operations.db \
  prototype/data-enterprise/approval-policies.json prototype/data-enterprise/documents.db > "$BK/data.sha256" 2>/dev/null || true

rollback() {
  echo "!! 升级失败，回滚到 pre0920-${TS} 镜像"
  docker tag "safe-office-console:pre0920-${TS}" safe-office-console:latest || true
  docker tag "safe-office-console-enterprise:pre0920-${TS}" safe-office-console-enterprise:latest || true
  docker compose up -d --no-deps --no-build console || true
  docker compose -f docker-compose.enterprise.yml up -d --no-deps --no-build console-enterprise || true
}
trap rollback ERR

echo "== 3/8 停容器并备份数据"
docker compose stop console
docker compose -f docker-compose.enterprise.yml stop console-enterprise
tar czf "$BK/data-public.tgz" prototype/data
tar czf "$BK/data-enterprise.tgz" prototype/data-enterprise

echo "== 4/8 解压新版本到 /opt/safe-office"
tar xzf "$PKG" -C /opt/safe-office
cat MANIFEST.json

echo "== 5/8 构建公网与企业镜像（可能数分钟，含前端构建）"
docker compose build \
  --build-arg ALPINE_MIRROR=mirrors.tuna.tsinghua.edu.cn \
  --build-arg NPM_REGISTRY=https://registry.npmmirror.com console
docker compose -f docker-compose.enterprise.yml build \
  --build-arg ALPINE_MIRROR=mirrors.tuna.tsinghua.edu.cn \
  --build-arg NPM_REGISTRY=https://registry.npmmirror.com console-enterprise

echo "== 6/8 启动前数据保留核对（应全部 OK）"
sha256sum -c "$BK/data.sha256"

echo "== 7/8 启动容器并等待健康检查"
docker compose up -d --no-deps --no-build console
docker compose -f docker-compose.enterprise.yml up -d --no-deps --no-build console-enterprise
for i in $(seq 1 40); do
  H1=$(docker inspect -f '{{.State.Health.Status}}' safe-office-console-1 2>/dev/null || echo starting)
  H2=$(docker inspect -f '{{.State.Health.Status}}' safe-office-enterprise 2>/dev/null || echo starting)
  if [ "$H1" = "healthy" ] && [ "$H2" = "healthy" ]; then break; fi
  sleep 3
done
test "$(docker inspect -f '{{.State.Health.Status}}' safe-office-console-1)" = healthy
test "$(docker inspect -f '{{.State.Health.Status}}' safe-office-enterprise)" = healthy

echo "== 8/8 验证"
docker ps --format '{{.Names}} | {{.Image}} | {{.Status}} | {{.Ports}}'
echo -n "public  :7812  "; curl -fsS http://127.0.0.1:7812/api/health; echo
echo -n "enterp  :7813  "; curl -fsS http://127.0.0.1:7813/api/health; echo
echo -n "HTTPS sslip.io "; curl -fsk --resolve 101-132-160-81.sslip.io:443:127.0.0.1 https://101-132-160-81.sslip.io/api/health; echo
echo -n "HTTPS nip.io   "; curl -fsk --resolve 101.132.160.81.nip.io:443:127.0.0.1 https://101.132.160.81.nip.io/api/health; echo
for p in 7812 7813; do
  echo -n "$p login="; curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$p/login.html
  echo -n " agent401="; curl -s -o /dev/null -w '%{http_code}' -X POST -H "Content-Type: application/json" -d '{}' http://127.0.0.1:$p/api/agent
  echo -n " contract401="; curl -s -o /dev/null -w '%{http_code}' -X POST -H "Content-Type: application/json" -d '{"action":"contract-options"}' http://127.0.0.1:$p/api/agent; echo
done
echo "-- 数据保留复核（users.json、documents.db 应 OK）"
grep -E 'users\.json|documents\.db' "$BK/data.sha256" | sha256sum -c - || true
echo "-- 镜像与容器内版本"
docker images --format '{{.Repository}}:{{.Tag}} {{.ID}}' | grep -E 'safe-office-(console|console-enterprise):(latest|pre0920)' | head -6
docker exec safe-office-console-1 sh -c 'grep -m1 version /app/package.json; ls /app/public/ui-dist/office.js /app/public/product.css'
echo "-- 启动日志摘要"
docker logs --tail 6 safe-office-console-1 2>&1 | sed -n '1,6p'
trap - ERR
echo "DONE 备份目录：$BK"
