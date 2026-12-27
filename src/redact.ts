import * as crypto from "node:crypto";

export interface RedactionReport {
  redactedText: string;
  count: number;
  kinds: string[];
}

interface SecretRule {
  kind: string;
  regex: RegExp;
}

const SECRET_RULES: SecretRule[] = [
  {
    kind: "pem_private_key",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{16,}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    kind: "aws_access_key",
    regex: /\b(?:AKIA|ASIA|A3T[A-Z0-9])[0-9A-Z]{16}\b/g,
  },
  {
    kind: "github_pat",
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
  },
  {
    kind: "google_api_key",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    kind: "slack_token",
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  },
  {
    kind: "api_bearer_sk",
    regex: /\bsk-(?:lm-|proj-|live-|test-|ant-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    kind: "jwt_token",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    kind: "db_uri_password",
    regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/]+:[^@\s/]{4,}@/g,
  },
  {
    kind: "secret_assignment",
    regex:
      /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|db[_-]?pass(?:word)?|password)\s*[:=]\s*["']?[A-Za-z0-9+/=._-]{16,}["']?/gi,
  },
];

function shortHash(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 8);
}

/**
 * Scrubs secret material (PEM private keys, AWS keys, PATs, API keys, JWTs, DB passwords,
 * and secret assignments) BEFORE tool outputs enter LLM context.
 */
export function redactSecrets(input: string): RedactionReport {
  let current = input;
  let total = 0;
  const kinds = new Set<string>();

  for (const rule of SECRET_RULES) {
    let localCount = 0;
    current = current.replace(rule.regex, (match) => {
      if (match.includes("[REDACTED:")) return match;
      localCount++;
      return `[REDACTED:${rule.kind}:sha256:${shortHash(match)}]`;
    });
    if (localCount > 0) {
      total += localCount;
      kinds.add(rule.kind);
    }
  }

  return {
    redactedText: current,
    count: total,
    kinds: [...kinds].sort(),
  };
}
