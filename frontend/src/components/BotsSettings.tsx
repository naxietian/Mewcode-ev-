import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, Bot, CheckCircle2, Info, Loader2, RefreshCw, Send } from 'lucide-react';
import { listBots, testBot, type BotChannel, type BotType } from '../lib/api';
import '../styles/advanced-settings.css';

type MessageKind = 'success' | 'error';

interface BotsMessage {
  kind: MessageKind;
  text: string;
}

/** 渠道类型 → 界面展示名。 */
export const BOT_TYPE_LABELS: Record<BotType, string> = {
  feishu: '飞书',
  lark: 'Lark',
  wecom: '企业微信',
  onebot: 'QQ(OneBot)',
  generic: '通用 Webhook',
};

const CONFIG_EXAMPLE = `bots:
  enabled: true
  channels:
    - name: feishu-main
      type: feishu
      enabled: true
      project: /home/me/project/demo
      token: "<入站校验令牌>"
      secret: "<事件订阅密钥>"
      verification_token: "<事件订阅 verification_token>"
      encrypt_key: "<事件订阅 encrypt_key>"
      allow_from: ["ou_xxx"]
    - name: wecom-notify
      type: wecom
      enabled: true
      webhook_url: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=..."
      encoding_aes_key: "<回调 encoding_aes_key>"
      corp_id: "<企业微信 corp_id>"
    - name: onebot-qq
      type: onebot
      enabled: true
      api_url: "http://127.0.0.1:3000"
      token: "<访问令牌>"`;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function botTypeLabel(type: BotType): string {
  return BOT_TYPE_LABELS[type] ?? BOT_TYPE_LABELS.generic;
}

function configState(configured: boolean): string {
  return configured ? '已配置' : '未配置';
}

/**
 * 设置 → 高级 → 机器人：展示 config.yaml 的 bots: 段解析结果（只读）
 * 与测试消息发送；真正的增删改由用户编辑 config.yaml 后刷新。
 */
export function BotsSettings() {
  const [enabled, setEnabled] = useState(false);
  const [channels, setChannels] = useState<BotChannel[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [message, setMessage] = useState<BotsMessage | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);

  const load = useCallback(async (mode: 'initial' | 'refresh') => {
    if (mode === 'initial') setLoading(true);
    else setRefreshing(true);
    try {
      const info = await listBots();
      setEnabled(info.enabled);
      setChannels(info.channels);
      setLoadError(null);
    } catch (error) {
      setLoadError(errorText(error));
    } finally {
      setLoading(false);
      if (mode === 'refresh') setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load('initial');
  }, [load]);

  const handleRefresh = () => {
    setMessage(null);
    void load('refresh');
  };

  const handleTest = async (channel: BotChannel) => {
    setTesting(channel.name);
    setMessage(null);
    try {
      const result = await testBot(channel.name);
      setMessage({
        kind: 'success',
        text: result.sent
          ? `机器人「${channel.name}」：测试消息已发送`
          : `机器人「${channel.name}」：测试消息请求已提交`,
      });
    } catch (error) {
      setMessage({ kind: 'error', text: `机器人「${channel.name}」：${errorText(error)}` });
    } finally {
      setTesting(null);
    }
  };

  const renderMessage = () =>
    message && (
      <div
        className={`mew-adv-banner ${message.kind === 'success' ? 'is-success' : 'is-error'}`}
        role={message.kind === 'error' ? 'alert' : 'status'}
        data-testid="bots-message"
        data-kind={message.kind}
      >
        {message.kind === 'success' ? (
          <CheckCircle2 size={16} aria-hidden="true" />
        ) : (
          <AlertCircle size={16} aria-hidden="true" />
        )}
        <span className="mew-adv-banner-text">{message.text}</span>
      </div>
    );

  const renderLoading = () => (
    <div className="mew-adv-state" data-testid="bots-loading" role="status">
      <Loader2 size={18} className="mew-adv-spin" aria-hidden="true" />
      <span>正在加载机器人配置…</span>
    </div>
  );

  const renderLoadError = () => (
    <div className="mew-adv-state mew-adv-state-error" data-testid="bots-error" role="alert">
      <AlertCircle size={22} aria-hidden="true" />
      <div className="mew-adv-state-title">机器人配置加载失败</div>
      <p className="mew-adv-state-desc">{loadError}</p>
      <button
        type="button"
        className="mew-btn mew-btn-primary mew-adv-retry"
        data-testid="bots-retry"
        disabled={refreshing}
        onClick={handleRefresh}
      >
        <RefreshCw size={14} aria-hidden="true" /> 重试
      </button>
    </div>
  );

  const renderChannels = () => {
    if (loading) return renderLoading();
    if (loadError && channels.length === 0) return renderLoadError();
    return (
      <>
        {loadError && (
          <div className="mew-adv-banner is-error" role="alert" data-testid="bots-load-error">
            <AlertCircle size={16} aria-hidden="true" />
            <span className="mew-adv-banner-text">{loadError}</span>
            <button
              type="button"
              className="mew-btn mew-adv-retry"
              data-testid="bots-retry"
              disabled={refreshing}
              onClick={handleRefresh}
            >
              <RefreshCw size={13} aria-hidden="true" /> 重试
            </button>
          </div>
        )}
        {channels.length === 0 ? (
          <div className="mew-adv-empty" data-testid="bots-empty">
            <Bot size={22} aria-hidden="true" />
            <span>
              还没有配置机器人渠道。在 config.yaml 的 bots.channels 下添加渠道后点击刷新。
            </span>
          </div>
        ) : (
          <div className="mew-adv-list" data-testid="bots-list">
            {channels.map((channel) => {
              const isTesting = testing === channel.name;
              return (
                <div
                  key={channel.name}
                  className={`mew-settings-card mew-adv-item mew-adv-bot-card${
                    channel.enabled ? '' : ' is-disabled'
                  }`}
                  data-testid={`bot-card-${channel.name}`}
                >
                  <div className="mew-adv-item-head mew-adv-bot-head">
                    <div className="mew-adv-item-title mew-adv-bot-title">
                      <span className="mew-adv-item-name">{channel.name}</span>
                      <span className="mew-adv-badge">{botTypeLabel(channel.type)}</span>
                      <span
                        className={`mew-adv-state-chip${channel.enabled ? ' is-on' : ''}`}
                        data-testid={`bot-enabled-${channel.name}`}
                      >
                        {channel.enabled ? '已启用' : '未启用'}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="mew-btn mew-adv-bot-test"
                      data-testid={`bot-test-${channel.name}`}
                      disabled={testing !== null}
                      onClick={() => void handleTest(channel)}
                    >
                      {isTesting ? (
                        <Loader2 size={13} className="mew-adv-spin" aria-hidden="true" />
                      ) : (
                        <Send size={13} aria-hidden="true" />
                      )}
                      {isTesting ? '发送中…' : '发送测试消息'}
                    </button>
                  </div>

                  <dl className="mew-adv-bot-meta">
                    <div className="mew-adv-bot-meta-item">
                      <dt>Webhook</dt>
                      <dd>{configState(channel.webhookConfigured)}</dd>
                    </div>
                    <div className="mew-adv-bot-meta-item">
                      <dt>Token</dt>
                      <dd>{configState(channel.tokenConfigured)}</dd>
                    </div>
                    <div className="mew-adv-bot-meta-item">
                      <dt>Secret</dt>
                      <dd>{configState(channel.secretConfigured)}</dd>
                    </div>
                    <div className="mew-adv-bot-meta-item">
                      <dt>项目</dt>
                      <dd>{channel.project ?? '当前活动会话'}</dd>
                    </div>
                    <div className="mew-adv-bot-meta-item">
                      <dt>允许来源</dt>
                      <dd>
                        {channel.allowFrom.length > 0 ? channel.allowFrom.join('、') : '未配置'}
                      </dd>
                    </div>
                    {channel.apiUrl && (
                      <div className="mew-adv-bot-meta-item">
                        <dt>API 地址</dt>
                        <dd className="mew-adv-bot-api-url">{channel.apiUrl}</dd>
                      </div>
                    )}
                  </dl>
                </div>
              );
            })}
          </div>
        )}
      </>
    );
  };

  return (
    <section
      className="mew-settings-panel mew-adv-panel"
      data-testid="settings-panel-bots"
      data-section="bots"
      aria-busy={loading ? true : undefined}
    >
      <header className="mew-settings-panel-head">
        <h3 className="mew-settings-panel-title">机器人</h3>
        <p className="mew-settings-panel-desc">
          通过飞书 / Lark、企业微信、QQ (OneBot)、通用 Webhook 接入 MewCode。机器人配置位于
          ~/.mewcode/config.yaml（或项目 .mewcode/config.yaml）的 bots: 段，修改后点击刷新即可看到最新状态。
          Bot 消息作用于当前活动会话；交互审批暂不支持（自动拒绝并在回复中提示）。
        </p>
      </header>

      <div className="mew-adv-toolbar">
        <div className="mew-adv-toolbar-note">
          {channels.length > 0 ? `已配置 ${channels.length} 个渠道` : '查看与测试机器人渠道'}
        </div>
        <button
          type="button"
          className="mew-btn"
          data-testid="bots-refresh"
          disabled={refreshing || testing !== null}
          onClick={handleRefresh}
        >
          <RefreshCw
            size={13}
            className={refreshing ? 'mew-adv-spin' : undefined}
            aria-hidden="true"
          />
          刷新
        </button>
      </div>

      {renderMessage()}

      <div className="mew-settings-card mew-adv-card mew-adv-bots-master">
        <div className="mew-settings-row mew-adv-row">
          <div className="mew-settings-row-text">
            <div className="mew-settings-row-title">机器人总开关</div>
            <div className="mew-settings-row-desc">
              config.yaml 中 bots.enabled 的当前值；在配置文件中修改后刷新本页。
            </div>
          </div>
          <div className="mew-adv-switch-wrap">
            <span
              className={`mew-adv-state-chip${enabled ? ' is-on' : ''}`}
              data-testid="bots-enabled"
              data-enabled={String(enabled)}
            >
              {enabled ? '已开启' : '已关闭'}
            </span>
          </div>
        </div>
      </div>

      {renderChannels()}

      <div className="mew-settings-card mew-adv-card mew-adv-bots-guide">
        <div className="mew-adv-card-head">
          <div className="mew-adv-card-title">接入说明与配置示例</div>
          <div className="mew-adv-card-desc">
            在 config.yaml 的 bots: 段配置总开关与渠道；保存并重载配置后生效。入站地址为{' '}
            <code>POST /bots/events/&lt;name&gt;</code>。通用 Webhook 请求头携带{' '}
            <code>X-Bot-Token: &lt;token&gt;</code>（也支持查询参数 <code>?token=&lt;token&gt;</code>）；
            OneBot 支持 <code>Authorization: Bearer &lt;token&gt;</code> 与{' '}
            <code>X-Signature: sha1=...</code>。
          </div>
        </div>
        <pre className="mew-adv-bot-yaml" data-testid="bots-yaml">
          <code>{CONFIG_EXAMPLE}</code>
        </pre>
        <div className="mew-adv-note mew-adv-bot-note">
          <Info size={15} aria-hidden="true" />
          <div>
            <p>
              渠道 <code>type</code> 可选：<code>feishu</code>（飞书）、<code>lark</code>（Lark）、
              <code>wecom</code>（企业微信）、<code>onebot</code>（QQ / OneBot）、
              <code>generic</code>（通用 Webhook）。
            </p>
            <p>
              <strong>飞书 / Lark：</strong>配置 <code>verification_token</code> 校验事件订阅的
              verification token；配置 <code>encrypt_key</code> 后进行事件签名校验与 AES 解密（加密事件）。
              <code>token</code>/<code>secret</code> 分别用于入站校验与事件订阅签名。
            </p>
            <p>
              <strong>企业微信（wecom）：</strong>配置 <code>encoding_aes_key</code> 与{' '}
              <code>corp_id</code> 后支持回调 URL 验证（GET echostr）与加密 XML 消息；请求 query 中的{' '}
              <code>msg_signature</code> 用于校验签名（需同时配置 <code>token</code> 参与签名），
              解密后按 <code>corp_id</code> 校验 receiveid。
            </p>
            <p>
              <strong>QQ (OneBot)：</strong>入站请求支持 <code>Authorization: Bearer &lt;token&gt;</code>{' '}
              鉴权（也兼容 <code>X-Bot-Token</code> / <code>?token=</code>）；配置 <code>secret</code>{' '}
              后还要求 <code>X-Signature: sha1=...</code> 签名（HMAC-SHA1）。<code>api_url</code> 用于回发消息。
            </p>
            <p>
              <strong>通用 Webhook：</strong>仍使用请求头 <code>X-Bot-Token: &lt;token&gt;</code> 或查询参数{' '}
              <code>?token=&lt;token&gt;</code> 校验来源。
            </p>
            <p>
              <code>project</code> 指定机器人绑定的工作区；留空时使用当前活动会话。
              <code>allow_from</code> 限制允许的发送者标识；Token、Secret 等敏感字段仅以配置状态展示，不会回显明文。
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

export default BotsSettings;
