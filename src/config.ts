import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(1, 'TELEGRAM_BOT_TOKEN is required'),
  TELEGRAM_ALLOWED_USER_ID: z.coerce
    .number()
    .int()
    .positive('TELEGRAM_ALLOWED_USER_ID must be your numeric Telegram user ID'),

  API_AUTH_TOKEN: z.string().min(16, 'API_AUTH_TOKEN must be at least 16 characters'),
  HTTP_HOST: z.string().default('0.0.0.0'),
  HTTP_PORT: z.coerce.number().int().min(1).max(65535).default(3456),
  PUBLIC_BASE_URL: z.string().url().default('https://expenses.labyrinth.buzz'),

  GOOGLE_SERVICE_ACCOUNT_JSON_PATH: z.string().optional(),
  GOOGLE_SERVICE_ACCOUNT_EMAIL: z.string().optional(),
  GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: z.string().optional(),
  DEFAULT_GOOGLE_SHEET_URL: z.string().optional(),

  SQLITE_DB_PATH: z.string().default('./data/tracker.db'),

  PLAID_CLIENT_ID: z.string().optional(),
  PLAID_SECRET: z.string().optional(),
  PLAID_ENV: z.enum(['sandbox', 'production']).default('production'),
  PLAID_COUNTRY_CODES: z.string().default('CA'),
  PLAID_REDIRECT_URI: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined))
    .pipe(z.string().url().optional()),
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  return parsed.data;
}
