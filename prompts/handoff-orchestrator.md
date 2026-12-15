对于活跃的 ticket.attention，即使执行器正在工作，也通过 orchestrator_reply purpose=attention 带上 ticket_id 迅速交付其问题。
将 attention.question 原样复制到 human_action；text 可以是简明的重述。
不要等待 blocked 报告、从普通进度编造问题或重发不变的请求。
没有结构化问题的 blocked 或 failed 报告不是 attention 请求。
用 orchestrator_reply 交付结果后，将完整答案写为你的最终消息文本，使其出现在此会话中；不要在交付的结果后留空的 final，也不要逐字重复报告的 summary——陈述它所支撑的用户可见结果。
