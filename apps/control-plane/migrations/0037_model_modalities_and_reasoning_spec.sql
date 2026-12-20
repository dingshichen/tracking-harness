-- 0037_model_modalities_and_reasoning_spec.sql
-- 扩展模型标准目录与组织/个人模型表的输入/输出模态规格，并平滑回填存量能力标记与默认思考强度范围
-- 作者: ding.shichen

-- 1. cc_model_catalog 补充 output_modalities 列
ALTER TABLE cc_model_catalog
  ADD COLUMN IF NOT EXISTS output_modalities JSONB NOT NULL DEFAULT '["text"]'::JSONB;

-- 清洗 cc_model_catalog.input_modalities 仅保留标准四项（text/image/audio/video），按固定顺序排列，空则回退 ["text"]
UPDATE cc_model_catalog
SET input_modalities = COALESCE(
  (
    SELECT jsonb_agg(m ORDER BY ord)
    FROM (
      SELECT DISTINCT
        CASE LOWER(TRIM(val))
          WHEN 'text' THEN 'text'
          WHEN 'txt' THEN 'text'
          WHEN 'string' THEN 'text'
          WHEN 'image' THEN 'image'
          WHEN 'images' THEN 'image'
          WHEN 'vision' THEN 'image'
          WHEN 'audio' THEN 'audio'
          WHEN 'speech' THEN 'audio'
          WHEN 'voice' THEN 'audio'
          WHEN 'video' THEN 'video'
          WHEN 'videos' THEN 'video'
          ELSE NULL
        END AS m,
        CASE LOWER(TRIM(val))
          WHEN 'text' THEN 1
          WHEN 'txt' THEN 1
          WHEN 'string' THEN 1
          WHEN 'image' THEN 2
          WHEN 'images' THEN 2
          WHEN 'vision' THEN 2
          WHEN 'audio' THEN 3
          WHEN 'speech' THEN 3
          WHEN 'voice' THEN 3
          WHEN 'video' THEN 4
          WHEN 'videos' THEN 4
          ELSE 99
        END AS ord
      FROM jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(input_modalities) = 'array' THEN input_modalities ELSE '["text"]'::JSONB END
      ) AS val
    ) normalized
    WHERE m IS NOT NULL
  ),
  CASE WHEN supports_vision THEN '["text","image"]'::JSONB ELSE '["text"]'::JSONB END
);

-- 回填 cc_model_catalog.output_modalities：结合历史生图/生视频能力标记
UPDATE cc_model_catalog
SET output_modalities = '["text","image","video"]'::JSONB
WHERE supports_image_generation = TRUE
  AND supports_video_generation = TRUE
  AND output_modalities = '["text"]'::JSONB;

UPDATE cc_model_catalog
SET output_modalities = '["text","image"]'::JSONB
WHERE supports_image_generation = TRUE
  AND supports_video_generation = FALSE
  AND output_modalities = '["text"]'::JSONB;

UPDATE cc_model_catalog
SET output_modalities = '["text","video"]'::JSONB
WHERE supports_image_generation = FALSE
  AND supports_video_generation = TRUE
  AND output_modalities = '["text"]'::JSONB;

-- 2. cc_models 补充 input_modalities 与 output_modalities 列
ALTER TABLE cc_models
  ADD COLUMN IF NOT EXISTS input_modalities JSONB NOT NULL DEFAULT '["text"]'::JSONB;

ALTER TABLE cc_models
  ADD COLUMN IF NOT EXISTS output_modalities JSONB NOT NULL DEFAULT '["text"]'::JSONB;

-- 存量 cc_models 平滑映射：旧有读图标记 -> input_modalities 包含 image
UPDATE cc_models
SET input_modalities = '["text","image"]'::JSONB
WHERE supports_vision = TRUE
  AND input_modalities = '["text"]'::JSONB;

-- 存量 cc_models 平滑映射：旧有生图/生视频标记 -> output_modalities
UPDATE cc_models
SET output_modalities = '["text","image","video"]'::JSONB
WHERE supports_image_generation = TRUE
  AND supports_video_generation = TRUE
  AND output_modalities = '["text"]'::JSONB;

UPDATE cc_models
SET output_modalities = '["text","image"]'::JSONB
WHERE supports_image_generation = TRUE
  AND supports_video_generation = FALSE
  AND output_modalities = '["text"]'::JSONB;

UPDATE cc_models
SET output_modalities = '["text","video"]'::JSONB
WHERE supports_image_generation = FALSE
  AND supports_video_generation = TRUE
  AND output_modalities = '["text"]'::JSONB;

-- 3. 存量 cc_models 默认思考强度范围平滑兼容：若已启用推理但当前 reasoning_effort 未包含在 supported_reasoning_efforts 中，自动补入
UPDATE cc_models
SET supported_reasoning_efforts = COALESCE(
  (
    SELECT jsonb_agg(eff ORDER BY ord)
    FROM (
      SELECT DISTINCT
        eff,
        CASE eff
          WHEN 'off' THEN 1
          WHEN 'low' THEN 2
          WHEN 'medium' THEN 3
          WHEN 'high' THEN 4
          WHEN 'xhigh' THEN 5
          WHEN 'max' THEN 6
          ELSE 99
        END AS ord
      FROM (
        SELECT jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(supported_reasoning_efforts) = 'array' THEN supported_reasoning_efforts ELSE '[]'::JSONB END
        ) AS eff
        UNION
        SELECT reasoning_effort AS eff
      ) combined
      WHERE eff IN ('off', 'low', 'medium', 'high', 'xhigh', 'max')
    ) ordered
  ),
  jsonb_build_array(reasoning_effort)
)
WHERE supports_reasoning = TRUE
  AND reasoning_effort IS NOT NULL
  AND NOT (
    CASE WHEN jsonb_typeof(supported_reasoning_efforts) = 'array' THEN supported_reasoning_efforts ELSE '[]'::JSONB END
    @> to_jsonb(reasoning_effort)
  );
