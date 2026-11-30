CREATE TABLE conversations (
  id BIGSERIAL PRIMARY KEY,
  platform TEXT NOT NULL CHECK (platform IN ('messenger','instagram')),
  external_user_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'bot' CHECK (state IN ('bot','human','closed')),
  bitrix_chat_id TEXT,
  last_customer_message_at TIMESTAMPTZ,
  last_agent_message_at TIMESTAMPTZ,
  handoff_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (platform, external_user_id)
);

CREATE TABLE messages (
  id BIGSERIAL PRIMARY KEY,
  conversation_id BIGINT NOT NULL REFERENCES conversations(id),
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  sender TEXT NOT NULL CHECK (sender IN ('customer','bot','agent','system')),
  text TEXT,
  external_message_id TEXT UNIQUE,
  route TEXT CHECK (route IN ('order_lookup','ai','handoff','forward','template')),
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received','processed','sent','failed')),
  meta_json JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX messages_conv_idx ON messages (conversation_id, id);
CREATE INDEX messages_pending_idx ON messages (created_at) WHERE status = 'received';

CREATE TABLE bitrix_auth (
  id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  access_token TEXT NOT NULL,
  refresh_token TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  domain TEXT NOT NULL,
  member_id TEXT NOT NULL,
  application_token TEXT NOT NULL
);
