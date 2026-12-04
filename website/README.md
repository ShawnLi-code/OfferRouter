# OfferRouter 独立官网 (`website/`)

纯静态单页官网，零后端、零数据库、零构建依赖。

## 目录结构

```text
website/
├── index.html                   # 官网主页面（暖白编辑台默认，自动支持深色切换）
├── styles.css                   # 响应式排版、色彩 Token 与交互样式
├── app.js                       # OS 自动探测、GitHub Releases/Stars 实时联动、互动风控路由器
├── assets/
│   ├── logo.svg / logo.png      # 品牌 Logo
│   ├── favicon.svg              # 站点图标
│   └── images/*.webp            # 100% 虚构示例数据渲染的 OfferRouter 实机界面图
└── deploy/
    ├── nginx-offerrouter.conf   # Nginx 静态站点配置模板（替换为你的域名即可）
    └── Caddyfile                # Caddy 自动 HTTPS 配置模板
```

## 本地预览

```bash
# 任意静态服务器即可，例如 Python 或 Node
python -m http.server 4173 -d website
# 访问 http://127.0.0.1:4173
```

## 部署到个人 Linux 服务器（1 分钟上线）

```bash
# 1. 上传静态目录到服务器
rsync -avz --delete website/ user@your-server:/var/www/offerrouter/

# 2A. 使用 Caddy（自动申请 HTTPS 证书）
# 把 deploy/Caddyfile 中的 offerrouter.example.com 改为你的域名后重载 Caddy

# 2B. 使用 Nginx
# 把 deploy/nginx-offerrouter.conf 放入 /etc/nginx/sites-enabled/ 并替换 server_name，
# 然后执行 nginx -t && systemctl reload nginx（建议搭配 certbot --nginx 开启 HTTPS）
```
