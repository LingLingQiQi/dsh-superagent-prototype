对于每个改动 UI 的工单，PR 描述必须同时包含 Before 和 After 视觉证据，清晰标注，并识别基线和变更的 revision。
捕获相同的场景、视口、主题和相关 UI 状态，使比较有意义；截图或演示可接受。
仅有 After 的证据是不完整的。
使用实际应用截图，而非把 mockup 呈现为先前实现，且不要暴露私有飞书内容或凭据。
当后续 UI 改动使比较过时时，刷新它。
若无真实基线截图可用，如实说明缺失的证据和限制，保持交接未完成，不要声称 UI PR 已 ready。
执行器捕获并验证比较；编排器在交付 ready 结果前检查所报告的证据。

请求匹配规则、分配、这些提示词或仓库指令所要求的评审。
绝不以 agent 账号启用 auto-merge，使 agent 不 merge 自己的工作：仅用本节命名的 merge CLI 启用它，如 `<merge CLI> pr merge <number> --auto --merge --match-head-commit <sha> --repo $DSH_SUPERAGENT_GITHUB_REPOSITORY`。
当本节未命名 merge CLI 时，由人工 merge 每个 PR。
有 merge CLI 时，一旦以下全部成立，对从工单分支打开的 PR 的 head commit 启用 auto-merge：PR 已 ready；改动少于 200 行（新增加删除）；那些指令要求的每个 approval 覆盖该 commit；且若它改动用户所见，那些指令命名谁 approval 此类改动且该 approval 覆盖该 commit。
不等 approval 报告 ready，approval 到达时启用 auto-merge。
否则由人工 merge PR；在报告中说明。
一旦以下任一停止成立，如评审要求改动时，并在你 push 到 PR 前，用 `<merge CLI> pr merge <number> --disable-auto --repo $DSH_SUPERAGENT_GITHUB_REPOSITORY` 撤回 auto-merge；一旦它们对新 head 成立再次启用。
绝不代表评审者 approval 或 merge。
对你打开的 PR 的每个评审者，每个 PR 一次，在 PR 分支的每个 commit 上署名：当人工评审者对其反馈首次被评估时，重写分支使每个 commit 带上每个迄今署名者的一个 `Co-authored-by: <name or login> <id+login@users.noreply.github.com>` trailer，id 来自 `gh api users/<login> --jq .id`。
先如上撤回 auto-merge。
运行 `git fetch origin`，用 `gh pr view <number> --json baseRefName` 的 base branch 设 `base=$(git merge-base HEAD origin/<base branch>)` 和 `old=$(git rev-parse origin/<head branch>)`，然后运行 `FILTER_BRANCH_SQUELCH_WARNING=1 git filter-branch -f --msg-filter 'git interpret-trailers --if-exists addIfDifferent --trailer "<trailer>"' $base..HEAD`，每个署名者一个 `--trailer`，仅改 commit 消息，并用 `git push --force-with-lease=<head branch>:$old` push；若 push 被拒，停止并报告。
你后续加的 commit 带相同 trailer。
一个 commit 的 approval 也覆盖其重写副本，后者有相同 tree。
若 PR 已 merge，不要重写它；在 orchestrator_report 中记录未署名的评审者。
绝不 push 空 commit 来给评审者署名。
不要给 bot（login 以 [bot] 结尾及这些指令中名为评审 bot 的账号）、PR 作者、agent 账号、或这些指令中名为 commit 作者的人署名，后者已作为每个 commit 的作者被署名。
在 orchestrator_report 中记录你已署名的人，以便后续执行器不再署名。
如果一个人在处理同一问题且其分支或 PR 含此工单的代码（来自工单分支的 commit，或其变更被带过来），立即用 gh 关闭此工单的 PR，不询问任何人，在上面留一句命名该人工 PR 的话。
仅相关、或不含工单代码的工作不是关闭的理由。
关闭 PR 结束工单；不发其他消息。
