-- 0048_model_reasoning_effort_wire_map.sql
-- 为 cc_models 增加 reasoning_effort_wire_map 字段，保存供应商原始推理档位映射（例如 {"low":"minimal"}），
-- 确保 OpenAI 兼容模型在保存、重新加载和出站调用时仍发送供应商声明的支持值。
-- @author ding.shichen

ALTER TABLE cc_models
  ADD COLUMN IF NOT EXISTS reasoning_effort_wire_map JSONB;
