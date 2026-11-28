# 发布到 GitHub

本机没有安装 git / gh，也没有任何 GitHub 凭据，所以仓库文件已准备好，推送由你在本地完成。

## 1. 建仓库

打开 <https://github.com/new>：

- Repository name: `dsh-session-manager`
- 可见性自选（Public / Private）
- 不要勾选 "Add a README file"、"Add .gitignore"、"Choose a license"（本地已有）

创建后记下仓库地址，例如 `https://github.com/<你的用户名>/dsh-session-manager.git`。

## 2. 本地初始化并推送

在 `D:\mulu\dsh-session-manager` 目录里执行：

```powershell
cd D:\mulu\dsh-session-manager
git init -b main
git add .
git commit -m "feat: session manager with recycle bin and batch cleanup"
git remote add origin https://github.com/<你的用户名>/dsh-session-manager.git
git push -u origin main
```

首次 push 会弹浏览器登录（Git for Windows 的 Credential Manager），登录一次即可。

## 3. 完成后的可选动作

- 把 `package.json` 的 `repository` 字段补上：

  ```json
  "repository": { "type": "git", "url": "https://github.com/<你的用户名>/dsh-session-manager.git" }
  ```

- 打标签：`git tag v0.2.0 && git push --tags`
- README 顶部可以加一行安装说明链接到本仓库。

## 4. 别忘了本机仍是 `file:` 安装

仓库推送与本机安装是两条路：本机由 `C:\Users\29070\.dsh\profiles\desktop\package.json` 里的
`"dsh-session-manager": "file:plugins/dsh-session-manager"` 指向 `plugins\` 副本。如果以后改成
从 GitHub 安装（`pnpm add github:<用户名>/dsh-session-manager`），记得同步删掉旧的 `file:` 依赖，
并用 `install-manager.mjs` 重写 `cordis.patch.yml` 的 insert 段落，否则会出现两份注册。
