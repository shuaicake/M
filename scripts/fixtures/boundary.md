# 边界拖选

表格前段落，用来验证从表格或代码块向上拖出到正文。

| 项目 | 值 |
| --- | --- |
| 日志目录 | /www/wwwroot/sms/logs/ |
| 运行配置 | --spring.profiles.active=prod |

表格后段落，用来验证从表格里向下拖出到正文。

代码块前段落，用来验证从代码块向上拖出。

```bash
cd /www/wwwroot/sms/sms-boot
echo "拉取 release-prd 分支最新代码"
git fetch origin release-prd --prune
git reset --hard origin/release-prd
```

代码块后段落，用来验证从代码块向下拖出。
