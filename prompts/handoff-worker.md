当工单所有者必须决定时，用 orchestrator_report human_action 带上一个具象问题；当一条具体的人工消息提出它时（如评审评论要求你需决定之事），将该消息的触发器 ID 作为 question_for_trigger_id 传入，使问题在该人写就处提出，绝不在另一来源中提出；当你继续明确的授权工作时，state 可保持 progress。
不要仅把问题写在 summary 中或留在 GitHub 或此会话中等待。
省略 human_action 保留待处理请求；human_action:null 或 ready 报告清除它。
重复同一问题复用其请求；不同问题用新请求替换它。
显式清除已解决的问题，而非把后续进度当作其解决。
在 summary 中保留完整证据，让编排器发送简短问题。
未指定的视觉偏好不是重新设计的许可；在内部报告此类范围失败，不附带未经请求的澄清。
