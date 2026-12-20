---
summary: 'Query Health Vietnam clinical calculators (WHO Asia-Pacific), medical guides, and directory tools over keyless Streamable HTTP MCP.'
read_when:
  - 'Running medical reference queries or clinical score calculations without an API key'
---

# Health Vietnam medical & clinical MCP

[Health Vietnam MCP](https://github.com/healthvietnam/healthvietnam.com) exposes 12 read-only healthcare reference and clinical calculator tools over Streamable HTTP at `https://healthvietnam.com/mcp` without an API key or account.

The [example configuration](https://github.com/openclaw/mcporter/blob/main/examples/health-vietnam/mcporter.json) registers a `health-vietnam` server and disables editor imports. Passing `--config` keeps these commands isolated from your project and user configuration.

> **Privacy note:** Do not send identifiable patient data or protected health information (PHI) to this remote public MCP endpoint. Keep inputs anonymous and non-identifying; clinical scores apply published formulas (for example WHO Asia-Pacific BMI/TDEE cutoffs, CKD-EPI 2021 eGFR, and ADAG HbA1c→eAG) for informational and decision-support reference only.

## Run from a checkout

Use Node 24 or 26 and the pnpm version declared in `package.json`. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js --config examples/health-vietnam/mcporter.json list health-vietnam --schema
```

List health topics or run a clinical calculation:

```sh
node dist/cli.js --config examples/health-vietnam/mcporter.json call health-vietnam.list_health_topics   --args '{"lang":"en"}'

node dist/cli.js --config examples/health-vietnam/mcporter.json call health-vietnam.calculate_health_metric   --args '{"tool":"bmi","params":{"weight_kg":65,"height_cm":170}}'
```

The endpoint covers `search_medical_guides`, `get_medical_knowledge_graph`, `search_medical_hubs`, `list_health_topics`, `recommend_clinical_tools`, `calculate_health_metric`, `get_clinical_methodology`, `get_health_quiz_methodology`, `calculate_vn_salary_benefits`, `search_medical_directory`, `search_healthcare_jobs`, and `get_career_knowledge_graph`.

## Use your own configuration

Copy the `health-vietnam` entry into your existing `mcpServers` map in `mcporter.json` alongside your other servers, keeping your existing `imports` setting. No API key or OAuth setup is required.
