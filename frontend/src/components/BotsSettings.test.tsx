import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { listBots, testBot, type BotChannel, type BotsInfo } from '../lib/api';
import { BotsSettings } from './BotsSettings';

vi.mock('../lib/api', () => ({
  listBots: vi.fn(),
  testBot: vi.fn(),
}));

const makeChannel = (overrides: Partial<BotChannel> = {}): BotChannel => ({
  name: 'feishu-main',
  type: 'feishu',
  enabled: true,
  project: '/work/demo',
  webhookConfigured: false,
  tokenConfigured: true,
  secretConfigured: true,
  allowFrom: ['ou_1'],
  ...overrides,
});

const mockListBots = vi.mocked(listBots);
const mockTestBot = vi.mocked(testBot);

const fiveChannels: BotChannel[] = [
  makeChannel({ name: 'feishu-main', type: 'feishu', allowFrom: ['ou_1', 'ou_2'] }),
  makeChannel({
    name: 'lark-main',
    type: 'lark',
    project: undefined,
    tokenConfigured: false,
    secretConfigured: false,
    allowFrom: [],
  }),
  makeChannel({
    name: 'wecom-notify',
    type: 'wecom',
    enabled: false,
    project: undefined,
    webhookConfigured: true,
    tokenConfigured: false,
    secretConfigured: false,
    allowFrom: [],
  }),
  makeChannel({
    name: 'onebot-qq',
    type: 'onebot',
    apiUrl: 'http://127.0.0.1:3000',
  }),
  makeChannel({
    name: 'generic-hook',
    type: 'generic',
    enabled: false,
    webhookConfigured: false,
    tokenConfigured: true,
    secretConfigured: false,
  }),
];

beforeEach(() => {
  vi.clearAllMocks();
});

describe('BotsSettings', () => {
  it('加载中展示 loading；加载完成后渲染总开关、渠道卡片、类型中文标签与配置状态', async () => {
    let resolveBots: (info: BotsInfo) => void = () => {};
    mockListBots.mockReturnValue(
      new Promise<BotsInfo>((resolve) => {
        resolveBots = resolve;
      }),
    );

    render(<BotsSettings />);
    expect(screen.getByTestId('bots-loading')).toBeInTheDocument();
    expect(screen.getByText('正在加载机器人配置…')).toBeInTheDocument();

    resolveBots({ enabled: true, channels: fiveChannels });

    const feishu = await screen.findByTestId('bot-card-feishu-main');
    expect(within(feishu).getByText('feishu-main')).toBeInTheDocument();
    expect(within(feishu).getByText('飞书')).toBeInTheDocument();
    expect(within(feishu).getByTestId('bot-enabled-feishu-main')).toHaveTextContent('已启用');
    expect(feishu).toHaveTextContent('Webhook未配置');
    expect(feishu).toHaveTextContent('Token已配置');
    expect(feishu).toHaveTextContent('Secret已配置');
    expect(feishu).toHaveTextContent('项目/work/demo');
    expect(feishu).toHaveTextContent('允许来源ou_1、ou_2');

    const lark = screen.getByTestId('bot-card-lark-main');
    expect(within(lark).getByText('Lark')).toBeInTheDocument();
    expect(lark).toHaveTextContent('Token未配置');
    expect(lark).toHaveTextContent('Secret未配置');
    expect(lark).toHaveTextContent('项目当前活动会话');
    expect(lark).toHaveTextContent('允许来源未配置');

    const wecom = screen.getByTestId('bot-card-wecom-notify');
    expect(within(wecom).getByText('企业微信')).toBeInTheDocument();
    expect(within(wecom).getByTestId('bot-enabled-wecom-notify')).toHaveTextContent('未启用');
    expect(wecom).toHaveTextContent('Webhook已配置');
    expect(wecom).toHaveClass('is-disabled');

    const onebot = screen.getByTestId('bot-card-onebot-qq');
    expect(within(onebot).getByText('QQ(OneBot)')).toBeInTheDocument();
    expect(onebot).toHaveTextContent('http://127.0.0.1:3000');

    const generic = screen.getByTestId('bot-card-generic-hook');
    expect(within(generic).getByText('通用 Webhook')).toBeInTheDocument();
    expect(within(generic).getByTestId('bot-enabled-generic-hook')).toHaveTextContent('未启用');

    const master = screen.getByTestId('bots-enabled');
    expect(master).toHaveTextContent('已开启');
    expect(master).toHaveAttribute('data-enabled', 'true');
    expect(screen.getByText('已配置 5 个渠道')).toBeInTheDocument();

    // 接入说明：入站地址、请求头与 YAML 示例均可见。
    const panel = screen.getByTestId('settings-panel-bots');
    expect(panel).toHaveTextContent('POST /bots/events/<name>');
    expect(panel).toHaveTextContent('X-Bot-Token: <token>');
    expect(panel).toHaveTextContent('?token=<token>');
    expect(panel).toHaveTextContent('Authorization: Bearer <token>');
    expect(panel).toHaveTextContent('X-Signature: sha1=...');
    expect(panel).toHaveTextContent('交互审批暂不支持（自动拒绝并在回复中提示）');
    const yaml = screen.getByTestId('bots-yaml');
    for (const fragment of [
      'bots:',
      'enabled: true',
      'channels:',
      'name: feishu-main',
      'type: feishu',
      'webhook_url:',
      'api_url:',
      'token:',
      'secret:',
      'project:',
      'allow_from:',
      // 飞书 / Lark 事件订阅：verification token 与 AES 事件解密密钥。
      'verification_token:',
      'encrypt_key:',
      // 企业微信回调 URL 验证 / 加密 XML：encoding_aes_key 与 corp_id。
      'encoding_aes_key:',
      'corp_id:',
    ]) {
      expect(yaml).toHaveTextContent(fragment);
    }

    expect(screen.getByTestId('bots-refresh')).toBeEnabled();
    expect(screen.queryByTestId('bots-empty')).toBeNull();
    expect(mockListBots).toHaveBeenCalledTimes(1);
  });

  it('空态展示说明与总开关关闭状态；刷新后拉取到渠道', async () => {
    mockListBots
      .mockResolvedValueOnce({ enabled: false, channels: [] })
      .mockResolvedValueOnce({ enabled: false, channels: [fiveChannels[0]!] });

    render(<BotsSettings />);
    expect(await screen.findByTestId('bots-empty')).toHaveTextContent('还没有配置机器人渠道');
    expect(screen.getByTestId('bots-enabled')).toHaveTextContent('已关闭');
    expect(screen.getByTestId('bots-enabled')).toHaveAttribute('data-enabled', 'false');
    expect(screen.queryByTestId('bots-list')).toBeNull();
    // 空态下仍展示配置示例。
    expect(screen.getByTestId('bots-yaml')).toHaveTextContent('bots:');

    fireEvent.click(screen.getByTestId('bots-refresh'));
    expect(await screen.findByTestId('bot-card-feishu-main')).toBeInTheDocument();
    expect(screen.queryByTestId('bots-empty')).toBeNull();
    expect(mockListBots).toHaveBeenCalledTimes(2);
  });

  it('点击发送测试消息调用 testBot：期间禁用按钮，成功后展示提示并可再次发送', async () => {
    mockListBots.mockResolvedValue({ enabled: true, channels: fiveChannels });
    let resolveTest: (result: { ok: boolean; sent: boolean }) => void = () => {};
    mockTestBot
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveTest = resolve;
        }),
      )
      .mockResolvedValueOnce({ ok: true, sent: false });

    render(<BotsSettings />);
    await screen.findByTestId('bot-card-feishu-main');

    const button = screen.getByTestId('bot-test-feishu-main');
    expect(button).toHaveTextContent('发送测试消息');
    fireEvent.click(button);

    await waitFor(() => expect(mockTestBot).toHaveBeenCalledWith('feishu-main'));
    // 请求进行中：按钮禁用以避免重复点击。
    expect(screen.getByTestId('bot-test-feishu-main')).toBeDisabled();
    expect(screen.getByTestId('bot-test-wecom-notify')).toBeDisabled();
    expect(screen.getByTestId('bots-refresh')).toBeDisabled();
    expect(screen.getByTestId('bot-test-feishu-main')).toHaveTextContent('发送中…');

    resolveTest({ ok: true, sent: true });
    const message = await screen.findByTestId('bots-message');
    expect(message).toHaveAttribute('data-kind', 'success');
    expect(message).toHaveAttribute('role', 'status');
    expect(message).toHaveTextContent('机器人「feishu-main」：测试消息已发送');
    await waitFor(() => expect(screen.getByTestId('bot-test-feishu-main')).toBeEnabled());

    // sent=false 时提示请求已提交；其他渠道的按钮也已恢复可用。
    fireEvent.click(screen.getByTestId('bot-test-wecom-notify'));
    await waitFor(() => expect(mockTestBot).toHaveBeenLastCalledWith('wecom-notify'));
    await waitFor(() =>
      expect(screen.getByTestId('bots-message')).toHaveTextContent(
        '机器人「wecom-notify」：测试消息请求已提交',
      ),
    );
    expect(screen.getByTestId('bots-message')).toHaveAttribute('data-kind', 'success');
  });

  it('测试消息失败时展示后端中文错误，按钮恢复可用', async () => {
    mockListBots.mockResolvedValue({ enabled: true, channels: [fiveChannels[2]!] });
    mockTestBot.mockRejectedValueOnce(
      new Error('发送测试消息失败：机器人渠道未启用（channel_disabled）'),
    );

    render(<BotsSettings />);
    await screen.findByTestId('bot-card-wecom-notify');

    fireEvent.click(screen.getByTestId('bot-test-wecom-notify'));
    const message = await screen.findByTestId('bots-message');
    expect(message).toHaveAttribute('data-kind', 'error');
    expect(message).toHaveAttribute('role', 'alert');
    expect(message).toHaveTextContent(
      '机器人「wecom-notify」：发送测试消息失败：机器人渠道未启用（channel_disabled）',
    );
    expect(screen.getByTestId('bot-test-wecom-notify')).toBeEnabled();
    expect(screen.getByTestId('bots-refresh')).toBeEnabled();
  });

  it('列表加载失败展示错误态，点击重试后恢复', async () => {
    mockListBots
      .mockRejectedValueOnce(new Error('读取机器人配置失败：bots 配置格式错误（config_invalid）'))
      .mockResolvedValueOnce({ enabled: true, channels: [fiveChannels[0]!] });

    render(<BotsSettings />);
    const errorState = await screen.findByTestId('bots-error');
    expect(errorState).toHaveAttribute('role', 'alert');
    expect(errorState).toHaveTextContent('机器人配置加载失败');
    expect(errorState).toHaveTextContent('读取机器人配置失败：bots 配置格式错误（config_invalid）');
    expect(screen.queryByTestId('bots-empty')).toBeNull();
    // 配置示例始终可见，便于用户修正 config.yaml。
    expect(screen.getByTestId('bots-yaml')).toHaveTextContent('bots:');

    fireEvent.click(screen.getByTestId('bots-retry'));
    expect(await screen.findByTestId('bot-card-feishu-main')).toBeInTheDocument();
    expect(screen.queryByTestId('bots-error')).toBeNull();
    expect(mockListBots).toHaveBeenCalledTimes(2);
  });
});
