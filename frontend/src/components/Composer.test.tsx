import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { Composer } from './Composer';

const wrap = (ui: React.ReactElement) => render(<MantineProvider>{ui}</MantineProvider>);

/** 模拟文件搜索结果：故意给超过 8 条，验证浮层最多展示 8 条。 */
const FILES = [
  'frontend/src/App.tsx',
  'frontend/src/components/Composer.tsx',
  'frontend/src/components/Composer.test.tsx',
  'frontend/src/styles/global.css',
  'frontend/src/styles/mention.css',
  'frontend/src/lib/api.ts',
  'frontend/package.json',
  'README.md',
  'docs/guide.md',
  'extra/ignored.ts',
];

function getInput(): HTMLTextAreaElement {
  return screen.getByTestId('composer-input') as HTMLTextAreaElement;
}

/** 模拟用户输入并把光标放到指定位置（默认文本末尾）；select 事件让组件同步光标。 */
function typeText(value: string, caret = value.length): HTMLTextAreaElement {
  const input = getInput();
  act(() => {
    input.focus();
  });
  fireEvent.change(input, { target: { value } });
  input.setSelectionRange(caret, caret);
  fireEvent.select(input);
  return input;
}

async function advance(ms = 150) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** 当前 aria-selected="true" 的条目文本（即完整路径）。 */
function selectedPath(): string | null {
  const selected = screen
    .getAllByRole('option')
    .find((option) => option.getAttribute('aria-selected') === 'true');
  return selected?.textContent ?? null;
}

describe('Composer（输入区）', () => {
  it('Enter 发送并清空，Shift+Enter 不发送', () => {
    const onSend = vi.fn();
    wrap(<Composer onSend={onSend} />);
    const input = screen.getByPlaceholderText(
      '给 mewcode 说点什么…（/ 调出指令）',
    ) as HTMLTextAreaElement;

    fireEvent.change(input, { target: { value: '你好' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('你好');
    expect(input.value).toBe('');
  });

  it('带文字的富文本粘贴不拦截、也不产生图片附件（正常走文本粘贴）', () => {
    wrap(<Composer onSend={() => undefined} />);
    const input = getInput();
    const richPaste = createEvent.paste(input, {
      clipboardData: {
        items: [
          { kind: 'file', type: 'image/png' },
          { kind: 'string', type: 'text/plain' },
        ],
        getData: (type: string) => (type === 'text/plain' ? '带文字的内容' : ''),
      },
    });
    fireEvent(input, richPaste);
    expect(screen.queryByTestId('composer-image')).toBeNull();
    expect(screen.queryByTestId('composer-image-error')).toBeNull();
    expect(screen.queryByTestId('paste-notice')).toBeNull();
  });

  it('空文本时发送按钮禁用', () => {
    wrap(<Composer onSend={() => undefined} />);
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
  });

  it('发送被拒（忙/失败）时草稿回到输入框，不吞消息', async () => {
    const onSend = vi.fn().mockResolvedValue(false);
    wrap(<Composer onSend={onSend} />);
    const input = getInput();

    fireEvent.change(input, { target: { value: '别丢了我' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('别丢了我');
    await screen.findByDisplayValue('别丢了我');
  });

  describe('图片输入', () => {
    const imageFile = (name = 'shot.png', type = 'image/png', body = 'hello-png') =>
      new File([body], name, { type });

    /** 模拟剪贴板粘贴文件：同时提供 items（带 getAsFile）与 files 两种形态。 */
    function pasteFiles(files: File[]) {
      const input = getInput();
      const event = createEvent.paste(input, {
        clipboardData: {
          items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
          files,
          getData: () => '',
        },
      });
      fireEvent(input, event);
    }

    it('粘贴图片生成预览，发送时带 content 与 images（原始 base64），不再出现旧提示', async () => {
      const onSend = vi.fn().mockResolvedValue(true);
      wrap(<Composer onSend={onSend} />);
      pasteFiles([imageFile()]);

      const preview = await screen.findByTestId('composer-image');
      expect(preview).toHaveAttribute('src', expect.stringMatching(/^data:image\/png;base64,/));
      expect(screen.getByTestId('composer-image-count')).toHaveTextContent('1/4');
      expect(screen.queryByTestId('paste-notice')).toBeNull();
      // 粘贴图片不插入乱码文本
      expect(getInput().value).toBe('');

      typeText('看这个');
      fireEvent.keyDown(getInput(), { key: 'Enter' });
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      expect(onSend).toHaveBeenCalledWith('看这个', [
        { media_type: 'image/png', data: 'aGVsbG8tcG5n' },
      ]);
      // 已被接受发送：附件与草稿都清空
      await waitFor(() => expect(screen.queryByTestId('composer-image')).toBeNull());
      expect(getInput().value).toBe('');
    });

    it('输入框内点击缩略图可查看大图，Esc/遮罩关闭，多张可左右切换', async () => {
      wrap(<Composer onSend={vi.fn()} />);
      pasteFiles([imageFile('a.png', 'image/png', 'aaa'), imageFile('b.png', 'image/png', 'bbb')]);
      await waitFor(() => expect(screen.getAllByTestId('composer-image-preview')).toHaveLength(2));

      const previewButton = screen.getAllByTestId('composer-image-preview')[0]!;
      expect(previewButton).toHaveAttribute('title', '点击查看大图');
      fireEvent.click(previewButton);
      expect(await screen.findByTestId('image-lightbox')).toBeInTheDocument();
      expect(screen.getByTestId('composer-image-lightbox-img')).toHaveAttribute(
        'src',
        'data:image/png;base64,YWFh',
      );
      expect(screen.getByText('1 / 2')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: '下一张' }));
      await waitFor(() =>
        expect(screen.getByTestId('composer-image-lightbox-img')).toHaveAttribute(
          'src',
          'data:image/png;base64,YmJi',
        ),
      );
      expect(screen.getByText('2 / 2')).toBeInTheDocument();

      fireEvent.keyDown(window, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByTestId('image-lightbox')).toBeNull());
      // 关闭大图不丢附件
      expect(screen.getAllByTestId('composer-image')).toHaveLength(2);

      fireEvent.click(screen.getAllByTestId('composer-image-preview')[0]!);
      await screen.findByTestId('image-lightbox');
      fireEvent.click(screen.getByTestId('image-lightbox'));
      await waitFor(() => expect(screen.queryByTestId('image-lightbox')).toBeNull());
    });

    it('仅图片消息可发送：content 为空字符串，Enter 与发送按钮都生效', async () => {
      const onSend = vi.fn().mockResolvedValue(true);
      wrap(<Composer onSend={onSend} />);
      pasteFiles([imageFile('only.jpg', 'image/jpeg', 'jpeg-bytes')]);
      await screen.findByTestId('composer-image');

      const sendBtn = screen.getByRole('button', { name: '发送' });
      expect(sendBtn).toBeEnabled();
      fireEvent.click(sendBtn);
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      expect(onSend).toHaveBeenCalledWith('', [
        { media_type: 'image/jpeg', data: 'anBlZy1ieXRlcw==' },
      ]);
    });

    it('发送被拒时同时恢复草稿与图片附件', async () => {
      const onSend = vi.fn().mockResolvedValue(false);
      wrap(<Composer onSend={onSend} />);
      pasteFiles([imageFile()]);
      await screen.findByTestId('composer-image');
      typeText('图注');
      fireEvent.keyDown(getInput(), { key: 'Enter' });
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(getInput().value).toBe('图注'));
      expect(screen.getByTestId('composer-image')).toBeInTheDocument();
    });

    it('超过 4 张：保留合法图片并提示数量上限', async () => {
      wrap(<Composer onSend={() => undefined} />);
      pasteFiles([1, 2, 3, 4, 5].map((i) => imageFile(`p${i}.png`)));
      await waitFor(() =>
        expect(screen.getByTestId('composer-image-error')).toHaveTextContent('最多添加 4 张图片'),
      );
      expect(screen.getAllByTestId('composer-image')).toHaveLength(4);
      expect(screen.getByTestId('composer-image-count')).toHaveTextContent('4/4');
    });

    it('超过 5 MiB：提示过大且不加入预览', async () => {
      wrap(<Composer onSend={() => undefined} />);
      const big = new File(['x'], 'big.png', { type: 'image/png' });
      Object.defineProperty(big, 'size', { value: 5 * 1024 * 1024 + 1 });
      pasteFiles([big]);
      await waitFor(() =>
        expect(screen.getByTestId('composer-image-error')).toHaveTextContent('单张不能超过 5 MB'),
      );
      expect(screen.queryByTestId('composer-image')).toBeNull();
    });

    it('不在图片白名单的图片类型按通用文件处理，不阻断同批次合法图片', async () => {
      wrap(<Composer onSend={() => undefined} />);
      pasteFiles([imageFile('a.bmp', 'image/bmp'), imageFile('ok.png', 'image/png')]);
      await waitFor(() => expect(screen.getAllByTestId('composer-image')).toHaveLength(1));
      // 非白名单的 image/* 不再报「不支持的图片格式」，而是作为通用文件附件保存。
      expect(screen.queryByTestId('composer-image-error')).toBeNull();
      const fileChip = screen.getByTestId('composer-file');
      expect(fileChip).toHaveAttribute('data-media-type', 'image/bmp');
      expect(screen.getByTestId('composer-file-name')).toHaveTextContent('a.bmp');
      expect(screen.getByTestId('composer-file-meta')).toHaveTextContent('BMP · 9 B');
    });

    it('可移除单张图片；移除后无文本时发送按钮禁用', async () => {
      wrap(<Composer onSend={() => undefined} />);
      pasteFiles([imageFile('a.png'), imageFile('b.png')]);
      await waitFor(() => expect(screen.getAllByTestId('composer-image')).toHaveLength(2));
      const removeButtons = screen.getAllByRole('button', { name: '移除图片' });
      fireEvent.click(removeButtons[0]!);
      await waitFor(() => expect(screen.getAllByTestId('composer-image')).toHaveLength(1));
      expect(screen.getByTestId('composer-image-count')).toHaveTextContent('1/4');
      fireEvent.click(screen.getAllByRole('button', { name: '移除图片' })[0]!);
      await waitFor(() => expect(screen.queryByTestId('composer-image')).toBeNull());
      expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
    });

    it('通过回形针按钮触发隐藏文件选择器，选择文件后生成预览', async () => {
      wrap(<Composer onSend={() => undefined} />);
      const fileInput = screen.getByTestId('image-file-input') as HTMLInputElement;
      const clickSpy = vi.spyOn(fileInput, 'click').mockImplementation(() => undefined);
      fireEvent.click(screen.getByTestId('attach-image'));
      expect(clickSpy).toHaveBeenCalledTimes(1);

      fireEvent.change(fileInput, { target: { files: [imageFile('picked.png')] } });
      await screen.findByTestId('composer-image');
      expect(screen.getByTestId('composer-image')).toHaveAttribute(
        'src',
        expect.stringMatching(/^data:image\/png;base64,/),
      );
    });

    it('拖拽文件到输入区：高亮提示并添加图片', async () => {
      wrap(<Composer onSend={() => undefined} />);
      const file = imageFile('drop.png');
      const dataTransfer = {
        types: ['Files'],
        files: [file],
        items: [{ kind: 'file', type: file.type, getAsFile: () => file }],
      };
      const input = getInput();
      fireEvent.dragEnter(input, { dataTransfer });
      expect(screen.getByTestId('composer-drop-hint')).toBeInTheDocument();
      fireEvent.drop(input, { dataTransfer });
      await screen.findByTestId('composer-image');
      expect(screen.queryByTestId('composer-drop-hint')).toBeNull();
    });

    it('带图片时输入 /compact 按普通消息发送，不被命令菜单吞掉', async () => {
      const onSend = vi.fn().mockResolvedValue(true);
      wrap(
        <Composer
          onSend={onSend}
          commands={[{ name: '/compact', description: '压缩上下文' }]}
        />,
      );
      pasteFiles([imageFile()]);
      await screen.findByTestId('composer-image');
      typeText('/compact');
      // 有图片附件时不展示命令候选
      expect(screen.queryByTestId('cmd-menu')).toBeNull();
      fireEvent.keyDown(getInput(), { key: 'Enter' });
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      expect(onSend).toHaveBeenCalledWith('/compact', [
        { media_type: 'image/png', data: 'aGVsbG8tcG5n' },
      ]);
    });
  });

  it('未连接时仍可输入，但发送被禁用', () => {
    const onSend = vi.fn();
    wrap(<Composer onSend={onSend} disabled />);
    const input = screen.getByRole('textbox') as HTMLTextAreaElement;

    fireEvent.change(input, { target: { value: '你好' } });
    expect(input).not.toBeDisabled();
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('流式时显示停止按钮并回调', () => {
    const onStop = vi.fn();
    wrap(<Composer onSend={() => undefined} streaming onStop={onStop} />);
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('输入命令前缀时显示命令提示并按前缀过滤', () => {
    wrap(
      <Composer
        onSend={() => undefined}
        commands={[
          { name: '/help', description: '帮助' },
          { name: '/clear', description: '清屏' },
        ]}
      />,
    );
    const input = getInput();
    fireEvent.change(input, { target: { value: '/he' } });
    expect(screen.getByText('/help')).toBeInTheDocument();
    expect(screen.queryByText('/clear')).not.toBeInTheDocument();
  });
});

describe('Composer / 通用文件附件', () => {
  const fileOf = (name = 'report.pdf', type = 'application/pdf', body = 'pdf-bytes') =>
    new File([body], name, { type });

  /** 模拟剪贴板粘贴文件：同时提供 items（带 getAsFile）与 files 两种形态。 */
  function pasteFiles(files: File[]) {
    const input = getInput();
    const event = createEvent.paste(input, {
      clipboardData: {
        items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
        files,
        getData: () => '',
      },
    });
    fireEvent(input, event);
  }

  it('粘贴非图片文件生成文件卡（无图片预览/灯箱），并按扩展名兜底 MIME', async () => {
    wrap(<Composer onSend={() => undefined} />);
    pasteFiles([fileOf('report.pdf', 'application/pdf', 'pdf-bytes')]);

    const chip = await screen.findByTestId('composer-file');
    expect(chip).toHaveAttribute('data-media-type', 'application/pdf');
    expect(screen.getByTestId('composer-file-name')).toHaveTextContent('report.pdf');
    expect(screen.getByTestId('composer-file-meta')).toHaveTextContent('PDF · 9 B');
    expect(screen.getByTestId('composer-file-count')).toHaveTextContent('1/8');
    expect(screen.queryByTestId('composer-image')).toBeNull();
    expect(screen.queryByTestId('composer-image-preview')).toBeNull();
    // 粘贴文件不插入乱码文本
    expect(getInput().value).toBe('');

    // 浏览器拿不到合法 MIME 时按扩展名映射；未知扩展名回退 octet-stream
    const notes = new File(['hello'], 'notes.md', { type: '' });
    const blob = new File(['xx'], 'blob.bin', { type: '' });
    fireEvent.change(screen.getByTestId('image-file-input'), { target: { files: [notes, blob] } });
    await waitFor(() => expect(screen.getAllByTestId('composer-file')).toHaveLength(3));
    const chips = screen.getAllByTestId('composer-file');
    expect(chips[1]).toHaveAttribute('data-media-type', 'text/markdown');
    expect(chips[1]).toHaveTextContent('MD · 5 B');
    expect(chips[2]).toHaveAttribute('data-media-type', 'application/octet-stream');
    expect(chips[2]).toHaveTextContent('BIN · 2 B');
  });

  it('纯文件消息可发送：content 为空串，onSend 第三参带文件 payload', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    wrap(<Composer onSend={onSend} />);
    pasteFiles([fileOf('notes.txt', 'text/plain', 'hello')]);
    await screen.findByTestId('composer-file');

    const sendBtn = screen.getByRole('button', { name: '发送' });
    expect(sendBtn).toBeEnabled();
    fireEvent.click(sendBtn);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith('', undefined, [
      { media_type: 'text/plain', name: 'notes.txt', data: 'aGVsbG8=' },
    ]);
    // 已被接受发送：文件卡清空
    await waitFor(() => expect(screen.queryByTestId('composer-files')).toBeNull());
    expect(getInput().value).toBe('');
  });

  it('图片与文件混合发送：第二参 images、第三参 files，且按原始 base64 传递', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    wrap(<Composer onSend={onSend} />);
    const image = new File(['hello-png'], 'shot.png', { type: 'image/png' });
    const pdf = fileOf('report.pdf', 'application/pdf', 'pdf-bytes');
    fireEvent.change(screen.getByTestId('image-file-input'), { target: { files: [image, pdf] } });
    await waitFor(() => expect(screen.getByTestId('composer-image')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('composer-file')).toBeInTheDocument());
    expect(screen.getByTestId('composer-image-count')).toHaveTextContent('1/4');
    expect(screen.getByTestId('composer-file-count')).toHaveTextContent('1/8');

    typeText('一起发');
    fireEvent.keyDown(getInput(), { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith(
      '一起发',
      [{ media_type: 'image/png', data: 'aGVsbG8tcG5n' }],
      [{ media_type: 'application/pdf', name: 'report.pdf', data: 'cGRmLWJ5dGVz' }],
    );
  });

  it('移除文件卡：清空后无文本时发送按钮禁用', async () => {
    wrap(<Composer onSend={() => undefined} />);
    pasteFiles([fileOf()]);
    await screen.findByTestId('composer-file');
    expect(screen.getByRole('button', { name: '发送' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: '移除文件' }));
    await waitFor(() => expect(screen.queryByTestId('composer-files')).toBeNull());
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
  });

  it('超过 8 个文件：保留 8 个并提示数量上限', async () => {
    wrap(<Composer onSend={() => undefined} />);
    pasteFiles(Array.from({ length: 9 }, (_, i) => fileOf(`f${i + 1}.txt`, 'text/plain', `b${i}`)));
    await waitFor(() =>
      expect(screen.getByTestId('composer-image-error')).toHaveTextContent(
        '每条消息最多添加 8 个文件',
      ),
    );
    expect(screen.getAllByTestId('composer-file')).toHaveLength(8);
    expect(screen.getByTestId('composer-file-count')).toHaveTextContent('8/8');
  });

  it('超过 20 MiB：提示文件过大且不加入文件卡；错误提示可手工关闭', async () => {
    wrap(<Composer onSend={() => undefined} />);
    const big = new File(['x'], 'big.pdf', { type: 'application/pdf' });
    Object.defineProperty(big, 'size', { value: 20 * 1024 * 1024 + 1 });
    pasteFiles([big]);
    await waitFor(() =>
      expect(screen.getByTestId('composer-image-error')).toHaveTextContent('文件过大：big.pdf'),
    );
    expect(screen.getByTestId('composer-image-error')).toHaveTextContent(
      '单文件不能超过 20 MB',
    );
    expect(screen.queryByTestId('composer-file')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '关闭图片提示' }));
    expect(screen.queryByTestId('composer-image-error')).toBeNull();
  });

  it('图片与文件分别计数：4 张图片 + 8 个文件仍可同时添加，互不占用名额', async () => {
    wrap(<Composer onSend={() => undefined} />);
    const files: File[] = [];
    for (let i = 0; i < 4; i += 1) {
      files.push(new File([`img${i}`], `p${i}.png`, { type: 'image/png' }));
    }
    for (let i = 0; i < 8; i += 1) {
      files.push(fileOf(`f${i}.txt`, 'text/plain', `t${i}`));
    }
    fireEvent.change(screen.getByTestId('image-file-input'), { target: { files } });
    await waitFor(() => expect(screen.getAllByTestId('composer-image')).toHaveLength(4));
    await waitFor(() => expect(screen.getAllByTestId('composer-file')).toHaveLength(8));
    expect(screen.queryByTestId('composer-image-error')).toBeNull();
  });

  it('拖拽通用文件到输入区：提示改为「添加附件」并生成文件卡', async () => {
    wrap(<Composer onSend={() => undefined} />);
    const file = fileOf('drop.pdf');
    const dataTransfer = {
      types: ['Files'],
      files: [file],
      items: [{ kind: 'file', type: file.type, getAsFile: () => file }],
    };
    const input = getInput();
    fireEvent.dragEnter(input, { dataTransfer });
    expect(screen.getByTestId('composer-drop-hint')).toHaveTextContent('松开以添加附件');
    fireEvent.drop(input, { dataTransfer });
    await screen.findByTestId('composer-file');
    expect(screen.queryByTestId('composer-drop-hint')).toBeNull();
  });

  it('发送被拒时同时恢复草稿与文件附件', async () => {
    const onSend = vi.fn().mockResolvedValue(false);
    wrap(<Composer onSend={onSend} />);
    pasteFiles([fileOf('notes.txt', 'text/plain', 'hello')]);
    await screen.findByTestId('composer-file');
    typeText('文件说明');
    fireEvent.keyDown(getInput(), { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getInput().value).toBe('文件说明'));
    expect(screen.getByTestId('composer-file-name')).toHaveTextContent('notes.txt');
  });

  it('带文件时输入 /compact 按普通消息发送，不被命令菜单吞掉', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    wrap(
      <Composer
        onSend={onSend}
        commands={[{ name: '/compact', description: '压缩上下文' }]}
      />,
    );
    pasteFiles([fileOf('notes.txt', 'text/plain', 'hello')]);
    await screen.findByTestId('composer-file');
    typeText('/compact');
    expect(screen.queryByTestId('cmd-menu')).toBeNull();
    fireEvent.keyDown(getInput(), { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith('/compact', undefined, [
      { media_type: 'text/plain', name: 'notes.txt', data: 'aGVsbG8=' },
    ]);
  });
});

describe('Composer / 斜杠命令候选', () => {
  const COMMANDS = [
    { name: '/help', description: '查看帮助' },
    { name: '/clear', description: '清空会话' },
    { name: '/model', description: '切换模型' },
  ];

  function commandItems(): HTMLElement[] {
    return screen.queryAllByTestId('cmd-item');
  }

  function activeCommand(): string | null {
    return commandItems().find((el) => el.getAttribute('data-active') === 'true')?.dataset.command ?? null;
  }

  it('输入 / 默认高亮第一项，带强调色选中属性，并过滤出全部匹配项', () => {
    wrap(<Composer onSend={() => undefined} commands={COMMANDS} />);
    const input = typeText('/');

    const items = commandItems();
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveAttribute('data-command', '/help');
    expect(items[0]).toHaveAttribute('data-active', 'true');
    expect(items[0]).toHaveAttribute('aria-selected', 'true');
    expect(items[1]).toHaveAttribute('aria-selected', 'false');
    expect(items[1]).not.toHaveAttribute('data-active');
    expect(activeCommand()).toBe('/help');
    expect(input).toHaveAttribute('aria-controls', screen.getByTestId('cmd-menu').id);
    expect(input).toHaveAttribute('aria-activedescendant', expect.stringContaining('-opt-0'));
    expect(screen.getByTestId('cmd-foot')).toHaveTextContent('↑↓ 选择 · Enter / Tab 采用 · Esc 关闭');

    fireEvent.change(input, { target: { value: '/c' } });
    expect(commandItems().map((el) => el.dataset.command)).toEqual(['/clear']);
    expect(activeCommand()).toBe('/clear');
  });

  it('↑/↓ 循环移动选中项', () => {
    wrap(<Composer onSend={() => undefined} commands={COMMANDS} />);
    const input = typeText('/');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(activeCommand()).toBe('/clear');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(activeCommand()).toBe('/model');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(activeCommand()).toBe('/help');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(activeCommand()).toBe('/model');
  });

  it('Enter 采用选中命令：填入 `/name `、聚焦光标置末尾、不发送；再次 Enter 正常发送', () => {
    const onSend = vi.fn();
    wrap(<Composer onSend={onSend} commands={COMMANDS} />);
    const input = typeText('/he');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(activeCommand()).toBe('/help');
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onSend).not.toHaveBeenCalled();
    expect(input).toHaveValue('/help ');
    expect(screen.queryByTestId('cmd-menu')).not.toBeInTheDocument();
    expect(input).toHaveFocus();
    expect(input.selectionStart).toBe('/help '.length);
    expect(input.selectionEnd).toBe('/help '.length);

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('/help ');
  });

  it('Tab 采用当前方向键选中的命令，不发送', () => {
    const onSend = vi.fn();
    wrap(<Composer onSend={onSend} commands={COMMANDS} />);
    const input = typeText('/');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(activeCommand()).toBe('/clear');
    fireEvent.keyDown(input, { key: 'Tab' });

    expect(onSend).not.toHaveBeenCalled();
    expect(input).toHaveValue('/clear ');
    expect(screen.queryByTestId('cmd-menu')).not.toBeInTheDocument();
  });

  it('Esc 关闭候选且不发送；继续改文本后恢复', () => {
    const onSend = vi.fn();
    wrap(<Composer onSend={onSend} commands={COMMANDS} />);
    const input = typeText('/he');

    expect(screen.getByTestId('cmd-menu')).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByTestId('cmd-menu')).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: '/hel' } });
    expect(screen.getByTestId('cmd-menu')).toBeInTheDocument();
    expect(activeCommand()).toBe('/help');
  });

  it('鼠标 hover 更新选中，点击采用命令', () => {
    const onSend = vi.fn();
    wrap(<Composer onSend={onSend} commands={COMMANDS} />);
    const input = typeText('/');

    fireEvent.mouseEnter(commandItems()[1]);
    expect(activeCommand()).toBe('/clear');
    fireEvent.mouseDown(commandItems()[1]);
    fireEvent.click(commandItems()[1]);

    expect(onSend).not.toHaveBeenCalled();
    expect(input).toHaveValue('/clear ');
    expect(screen.queryByTestId('cmd-menu')).not.toBeInTheDocument();
  });

  it('commands 为空时输入 / 仍给出可见提示，Esc 可关闭、修改文本后恢复', () => {
    wrap(<Composer onSend={() => undefined} />);
    const input = typeText('/');

    expect(screen.getByTestId('cmd-menu')).toBeInTheDocument();
    expect(screen.getByTestId('cmd-menu')).toHaveTextContent('输入 / 调用指令 · 暂无可用指令');
    expect(commandItems()).toHaveLength(0);

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('cmd-menu')).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: '/he' } });
    expect(screen.getByTestId('cmd-menu')).toBeInTheDocument();
    expect(screen.getByTestId('cmd-menu')).toHaveTextContent('输入 / 调用指令 · 暂无可用指令');
  });

  it('无匹配命令时提示无匹配，Enter 发送原文', () => {
    const onSend = vi.fn();
    wrap(<Composer onSend={onSend} commands={COMMANDS} />);
    const input = typeText('/zzz');

    expect(screen.getByTestId('cmd-menu')).toHaveTextContent('没有匹配「/zzz」的指令');
    expect(commandItems()).toHaveLength(0);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('/zzz');
  });

  it('输入 /cmd args 或含空格后不再显示命令名候选，Enter 正常发送', () => {
    const onSend = vi.fn();
    wrap(<Composer onSend={onSend} commands={COMMANDS} />);
    const input = typeText('/help arg');

    expect(screen.queryByTestId('cmd-menu')).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('/help arg');
  });

  it('采用后再退格回命令名会重新打开候选；IME 组合期间不打开也不拦截', () => {
    const onSend = vi.fn();
    wrap(<Composer onSend={onSend} commands={COMMANDS} />);
    const input = typeText('/he');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input).toHaveValue('/help ');
    expect(screen.queryByTestId('cmd-menu')).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: '/help' } });
    expect(screen.getByTestId('cmd-menu')).toBeInTheDocument();

    fireEvent.compositionStart(input);
    expect(screen.queryByTestId('cmd-menu')).not.toBeInTheDocument();
    const enter = createEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent(input, enter);
    expect(onSend).not.toHaveBeenCalled();
    expect(input).toHaveValue('/help');

    fireEvent.compositionEnd(input);
    expect(screen.getByTestId('cmd-menu')).toBeInTheDocument();
  });
});

describe('Composer @ 文件补全', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('未传 searchFiles 时不启用 @ 补全，旧行为不变', () => {
    const onSend = vi.fn();
    wrap(<Composer onSend={onSend} />);
    const input = typeText('@App');

    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();
    expect(screen.queryByRole('listbox', { name: '文件补全' })).not.toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('@App');
  });

  it('与 / 命令候选不冲突：@ 触发 mention 时只显示 mention 并优先采用文件', async () => {
    const onSend = vi.fn();
    const searchFiles = vi.fn(async () => ['src/App.tsx']);
    wrap(
      <Composer
        onSend={onSend}
        commands={[{ name: '/help', description: '帮助' }]}
        searchFiles={searchFiles}
      />,
    );
    const input = typeText('@Ap');
    expect(screen.queryByTestId('cmd-menu')).not.toBeInTheDocument();
    await advance(200);
    expect(screen.getByTestId('mention-menu')).toBeInTheDocument();
    expect(screen.getByText('src/App.tsx')).toBeInTheDocument();

    // mention 打开时 Enter 采用文件，而不是被命令候选拦截
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    expect(input).toHaveValue('@src/App.tsx ');
    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();
    expect(screen.queryByTestId('cmd-menu')).not.toBeInTheDocument();

    // 改为 / 前缀后由命令候选接管
    fireEvent.change(input, { target: { value: '/he' } });
    expect(screen.getByTestId('cmd-menu')).toBeInTheDocument();
    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();
  });

  it('disabled 时即使传入 searchFiles 也不触发 @ 补全', async () => {
    const searchFiles = vi.fn(async (_query: string) => ['src/a.ts']);
    wrap(<Composer onSend={() => undefined} searchFiles={searchFiles} disabled />);
    typeText('@a');

    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();
    await advance(200);
    expect(searchFiles).not.toHaveBeenCalled();
  });

  it('空 query：输入 @ 立即打开浮层，防抖后查询空串，最多展示 8 条且文本含完整路径', async () => {
    const searchFiles = vi.fn(async (_query: string) => FILES);
    wrap(<Composer onSend={() => undefined} searchFiles={searchFiles} />);
    typeText('看看 @');

    const menu = screen.getByTestId('mention-menu');
    expect(menu).toHaveAttribute('role', 'listbox');
    expect(screen.getByText('搜索中…')).toBeInTheDocument();
    expect(searchFiles).not.toHaveBeenCalled();

    await advance(149);
    expect(searchFiles).not.toHaveBeenCalled();
    await advance(1);
    expect(searchFiles).toHaveBeenCalledWith('');

    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(8);
    expect(screen.getByText('frontend/src/App.tsx')).toBeInTheDocument();
    expect(screen.getByText('README.md')).toBeInTheDocument();
    expect(screen.queryByText('docs/guide.md')).not.toBeInTheDocument();
    expect(screen.queryByText('extra/ignored.ts')).not.toBeInTheDocument();
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    expect(options[1]).toHaveAttribute('aria-selected', 'false');
    expect(screen.queryByText('搜索中…')).not.toBeInTheDocument();
  });

  it('有 query：防抖后按 query 查询；连续输入只请求最后一次', async () => {
    const searchFiles = vi.fn(async (q: string) =>
      q === 'com' ? ['frontend/src/components/Composer.tsx'] : ['should-not-show.ts'],
    );
    wrap(<Composer onSend={() => undefined} searchFiles={searchFiles} />);
    typeText('修一下 @co');
    await advance(100);
    expect(searchFiles).not.toHaveBeenCalled();

    typeText('修一下 @com');
    await advance(149);
    expect(searchFiles).not.toHaveBeenCalled();
    await advance(1);
    expect(searchFiles).toHaveBeenCalledTimes(1);
    expect(searchFiles).toHaveBeenCalledWith('com');
    expect(screen.getByText('frontend/src/components/Composer.tsx')).toBeInTheDocument();
    expect(screen.queryByText('should-not-show.ts')).not.toBeInTheDocument();
  });

  it('邮箱等非边界 @ 不触发；空白之后的 @ 触发', async () => {
    const searchFiles = vi.fn(async (_query: string) => ['src/a.ts']);
    wrap(<Composer onSend={() => undefined} searchFiles={searchFiles} />);

    typeText('mail me@example.com');
    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();
    await advance(200);
    expect(searchFiles).not.toHaveBeenCalled();

    typeText('mail me@example.com @app');
    expect(screen.getByTestId('mention-menu')).toBeInTheDocument();
    await advance(150);
    expect(searchFiles).toHaveBeenCalledWith('app');
    expect(screen.getByText('src/a.ts')).toBeInTheDocument();
  });

  it('ArrowDown/ArrowUp 循环选择，Enter 采用：替换 @query、保留光标后文本、光标定位、保持聚焦与撑高，且不发送', async () => {
    const onSend = vi.fn();
    const searchFiles = vi.fn(async () => ['src/a.ts', 'src/b.ts', 'src/c.ts']);
    wrap(<Composer onSend={onSend} searchFiles={searchFiles} />);
    // 光标位于 'co' 之后（文本中间），'谢谢' 在光标之后，验证保留光标后文本
    const input = typeText('看看 @co谢谢', 6);
    await advance(150);
    expect(searchFiles).toHaveBeenCalledWith('co');
    expect(screen.getAllByRole('option')).toHaveLength(3);

    expect(selectedPath()).toBe('src/a.ts');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(selectedPath()).toBe('src/b.ts');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(selectedPath()).toBe('src/c.ts');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(selectedPath()).toBe('src/a.ts'); // 末尾回到开头
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(selectedPath()).toBe('src/c.ts'); // 开头回到末尾
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(selectedPath()).toBe('src/b.ts');

    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 96 });
    const enter = createEvent.keyDown(input, { key: 'Enter' });
    fireEvent(input, enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(onSend).not.toHaveBeenCalled();
    expect(input.value).toBe('看看 @src/b.ts 谢谢');
    expect(input.selectionStart).toBe(13);
    expect(input.selectionEnd).toBe(13);
    expect(input).toHaveFocus();
    // 默认最小高度 104px 大于内容高度 96px，因此保持 104px。
    expect(input.style.height).toBe('104px');
    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();

    // 浮层关闭后 Enter 恢复发送
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('看看 @src/b.ts 谢谢');
  });

  it('Tab 采用当前选中项并阻止焦点移出', async () => {
    const searchFiles = vi.fn(async () => ['a.ts', 'b.ts']);
    wrap(<Composer onSend={() => undefined} searchFiles={searchFiles} />);
    const input = typeText('@a');
    await advance(150);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(selectedPath()).toBe('b.ts');

    const tab = createEvent.keyDown(input, { key: 'Tab' });
    fireEvent(input, tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(input.value).toBe('@b.ts ');
    expect(input.selectionStart).toBe(6);
    expect(input).toHaveFocus();
    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();
  });

  it('Esc 关闭浮层、保留文本且不关闭其他（不冒泡）；关闭后 Enter 正常发送', async () => {
    const onSend = vi.fn();
    const searchFiles = vi.fn(async () => ['src/a.ts']);
    const onParentKeyDown = vi.fn();
    render(
      <MantineProvider>
        <div onKeyDown={onParentKeyDown}>
          <Composer onSend={onSend} searchFiles={searchFiles} />
        </div>
      </MantineProvider>,
    );
    const input = typeText('hi @a');
    await advance(150);
    expect(screen.getByTestId('mention-menu')).toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();
    expect(onParentKeyDown).not.toHaveBeenCalled();
    expect(input.value).toBe('hi @a');
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('hi @a');
  });

  it('鼠标点击条目采用；mousedown 阻止默认以避免输入框失焦', async () => {
    const onSend = vi.fn();
    const searchFiles = vi.fn(async () => ['src/a.ts', 'src/b.ts']);
    wrap(<Composer onSend={onSend} searchFiles={searchFiles} />);
    const input = typeText('@x');
    await advance(150);

    const option = screen.getByText('src/b.ts').closest('[role="option"]') as HTMLElement;
    const down = createEvent.mouseDown(option);
    fireEvent(option, down);
    expect(down.defaultPrevented).toBe(true);

    fireEvent.click(option);
    expect(input.value).toBe('@src/b.ts ');
    expect(input.selectionStart).toBe(10);
    expect(input).toHaveFocus();
    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('显示加载态与空结果态，空结果时没有可选项', async () => {
    let finish: (files: string[]) => void = () => undefined;
    const searchFiles = vi.fn(
      (_query: string) =>
        new Promise<string[]>((resolve) => {
          finish = resolve;
        }),
    );
    wrap(<Composer onSend={() => undefined} searchFiles={searchFiles} />);
    typeText('@zzz');

    expect(screen.getByTestId('mention-menu')).toBeInTheDocument();
    expect(screen.getByText('搜索中…')).toBeInTheDocument();
    expect(screen.queryAllByRole('option')).toHaveLength(0);

    await advance(150);
    expect(searchFiles).toHaveBeenCalledWith('zzz');
    expect(screen.getByText('搜索中…')).toBeInTheDocument();
    expect(screen.queryAllByRole('option')).toHaveLength(0);

    await act(async () => {
      finish([]);
      await Promise.resolve();
    });
    expect(screen.queryByText('搜索中…')).not.toBeInTheDocument();
    expect(screen.getByText('没有匹配的文件')).toBeInTheDocument();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
  });

  it('searchFiles 失败时显示失败状态且不产生选项', async () => {
    const searchFiles = vi.fn(async (_query: string): Promise<string[]> => {
      throw new Error('boom');
    });
    wrap(<Composer onSend={() => undefined} searchFiles={searchFiles} />);
    typeText('@x');
    await advance(150);

    expect(screen.getByText('文件搜索失败，可按 Esc 关闭')).toBeInTheDocument();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
  });

  it('过期响应不覆盖新查询结果', async () => {
    const requests: Array<{ query: string; resolve: (files: string[]) => void }> = [];
    const searchFiles = vi.fn(
      (query: string) =>
        new Promise<string[]>((resolve) => {
          requests.push({ query, resolve });
        }),
    );
    wrap(<Composer onSend={() => undefined} searchFiles={searchFiles} />);
    typeText('@a');
    await advance(150);
    expect(searchFiles).toHaveBeenCalledWith('a');
    expect(requests).toHaveLength(1);

    typeText('@ab');
    await advance(150);
    expect(searchFiles).toHaveBeenCalledWith('ab');
    expect(requests).toHaveLength(2);

    // 新查询先生效
    await act(async () => {
      requests[1]!.resolve(['new/ab.ts']);
      await Promise.resolve();
    });
    expect(screen.getByText('new/ab.ts')).toBeInTheDocument();

    // 旧查询迟到：不得覆盖新结果
    await act(async () => {
      requests[0]!.resolve(['old/a.ts']);
      await Promise.resolve();
    });
    expect(screen.getByText('new/ab.ts')).toBeInTheDocument();
    expect(screen.queryByText('old/a.ts')).not.toBeInTheDocument();
  });

  it('点击外部或失焦关闭浮层；再次输入会重新打开', async () => {
    const searchFiles = vi.fn(async () => ['src/a.ts']);
    wrap(<Composer onSend={() => undefined} searchFiles={searchFiles} />);
    const input = typeText('@a');
    await advance(150);
    expect(screen.getByTestId('mention-menu')).toBeInTheDocument();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();

    typeText('@ab');
    await advance(150);
    expect(screen.getByTestId('mention-menu')).toBeInTheDocument();

    fireEvent.blur(input);
    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();
  });

  it('IME composition 期间不触发、不拦截按键；组合结束后恢复补全', async () => {
    const onSend = vi.fn();
    const searchFiles = vi.fn(async () => ['src/a.ts']);
    wrap(<Composer onSend={onSend} searchFiles={searchFiles} />);
    const input = getInput();
    act(() => {
      input.focus();
    });

    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: '@a' } });
    input.setSelectionRange(2, 2);
    fireEvent.select(input);
    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();
    await advance(200);
    expect(searchFiles).not.toHaveBeenCalled();

    // 组合期间 Enter：不采用、不发送
    const enter = createEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent(input, enter);
    expect(onSend).not.toHaveBeenCalled();
    expect(input.value).toBe('@a');

    // 组合结束：重新识别并触发补全
    fireEvent.compositionEnd(input);
    expect(screen.getByTestId('mention-menu')).toBeInTheDocument();
    await advance(150);
    expect(searchFiles).toHaveBeenCalledWith('a');
    expect(screen.getByText('src/a.ts')).toBeInTheDocument();
  });

  it('IME 组合期间按 Enter 不发送（保留原有行为）', () => {
    const onSend = vi.fn();
    wrap(<Composer onSend={onSend} />);
    const input = typeText('你好');

    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('你好');
  });
});

describe('Composer 底栏：审批模式与模型选择', () => {
  const MODEL_INFO = {
    model: 'deepseek-v4',
    provider: 'DeepSeek',
    models: ['deepseek-v4', 'kimi-k2', 'glm-5'],
    contextWindow: 200_000,
  };

  it('权限下拉：默认“仅可查看”，菜单列出三项标题/说明/推荐/当前勾选，选择后回调并关闭', () => {
    const onSelectPermissionMode = vi.fn();
    wrap(
      <Composer
        onSend={() => undefined}
        permissionMode="default"
        onSelectPermissionMode={onSelectPermissionMode}
      />,
    );
    const trigger = screen.getByTestId('composer-permission');
    expect(trigger).toHaveTextContent('仅可查看');
    expect(trigger).toHaveAttribute('data-mode', 'default');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(trigger);
    const menu = screen.getByTestId('permission-menu');
    expect(menu).toHaveAttribute('role', 'menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(3);

    const defaultOption = screen.getByTestId('permission-option-default');
    expect(defaultOption).toHaveAttribute('aria-checked', 'true');
    expect(defaultOption).toHaveTextContent('仅可查看');
    expect(defaultOption).toHaveTextContent('读取文件；修改或外部操作需要你授权');
    const acceptOption = screen.getByTestId('permission-option-acceptEdits');
    expect(acceptOption).toHaveAttribute('aria-checked', 'false');
    expect(acceptOption).toHaveTextContent('工作区内修改');
    expect(acceptOption).toHaveTextContent('推荐');
    expect(acceptOption).toHaveTextContent('文件工具限定在当前工作区');
    const bypassOption = screen.getByTestId('permission-option-bypassPermissions');
    expect(bypassOption).toHaveTextContent('完全权限');
    expect(bypassOption).toHaveTextContent('以当前系统账户运行；不使用文件和网络沙箱');

    fireEvent.click(acceptOption);
    expect(onSelectPermissionMode).toHaveBeenCalledWith('acceptEdits');
    expect(screen.queryByTestId('permission-menu')).toBeNull();
  });

  it('计划模式：触发器显示“计划模式”，菜单仍列 3 个普通模式，选择即回调退出计划', () => {
    const onSelectPermissionMode = vi.fn();
    wrap(
      <Composer
        onSend={() => undefined}
        permissionMode="acceptEdits"
        planActive
        onSelectPermissionMode={onSelectPermissionMode}
      />,
    );
    const trigger = screen.getByTestId('composer-permission');
    expect(trigger).toHaveTextContent('计划模式');
    expect(trigger).toHaveAttribute('data-mode', 'plan');

    fireEvent.click(trigger);
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(3);
    expect(screen.queryByTestId('permission-option-plan')).toBeNull();
    expect(screen.getByTestId('permission-option-acceptEdits')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByTestId('permission-option-default'));
    expect(onSelectPermissionMode).toHaveBeenCalledWith('default');
    expect(screen.queryByTestId('permission-menu')).toBeNull();
  });

  it('离线时权限触发器禁用且不打开菜单；流式中仍可切换', () => {
    const { rerender } = wrap(<Composer onSend={() => undefined} disabled />);
    const trigger = screen.getByTestId('composer-permission');
    expect(trigger).toBeDisabled();
    fireEvent.click(trigger);
    expect(screen.queryByTestId('permission-menu')).toBeNull();

    rerender(
      <MantineProvider>
        <Composer onSend={() => undefined} streaming onStop={() => undefined} />
      </MantineProvider>,
    );
    const streamingTrigger = screen.getByTestId('composer-permission');
    expect(streamingTrigger).not.toBeDisabled();
    fireEvent.click(streamingTrigger);
    expect(screen.getByTestId('permission-menu')).toBeInTheDocument();
  });

  it('权限菜单：点击内部不关闭，点击外部或 Esc 关闭', () => {
    wrap(<Composer onSend={() => undefined} permissionMode="default" />);
    fireEvent.click(screen.getByTestId('composer-permission'));
    const menu = screen.getByTestId('permission-menu');

    fireEvent.mouseDown(menu);
    expect(screen.getByTestId('permission-menu')).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('permission-menu')).toBeNull();

    fireEvent.click(screen.getByTestId('composer-permission'));
    expect(screen.getByTestId('permission-menu')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId('composer-permission'), { key: 'Escape' });
    expect(screen.queryByTestId('permission-menu')).toBeNull();
  });

  it('模型下拉：展示当前模型/上下文徽标与当前服务模型，搜索、点击与 Enter 选择均回调并关闭', () => {
    const onSelectModel = vi.fn();
    wrap(<Composer onSend={() => undefined} modelInfo={MODEL_INFO} onSelectModel={onSelectModel} />);
    const trigger = screen.getByTestId('composer-model');
    expect(trigger).toHaveTextContent('deepseek-v4');
    expect(trigger).toHaveTextContent('200K');
    expect(screen.queryByTestId('model-menu')).toBeNull();

    fireEvent.click(trigger);
    expect(screen.getByTestId('model-menu')).toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const options = screen.getAllByTestId('model-option');
    expect(options.map((el) => el.dataset.model)).toEqual(['deepseek-v4', 'kimi-k2', 'glm-5']);
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    expect(options[0]).toHaveTextContent('DeepSeek');
    expect(options[0]).toHaveTextContent('200K');
    expect(screen.getByTestId('model-search')).toHaveFocus();

    // 搜索过滤
    fireEvent.change(screen.getByTestId('model-search'), { target: { value: 'kimi' } });
    const filtered = screen.getAllByTestId('model-option');
    expect(filtered).toHaveLength(1);
    expect(filtered[0]).toHaveTextContent('kimi-k2');
    fireEvent.click(filtered[0]);
    expect(onSelectModel).toHaveBeenCalledWith('kimi-k2');
    expect(screen.queryByTestId('model-menu')).toBeNull();

    // 键盘：搜索后 Enter 选择当前高亮项
    fireEvent.click(trigger);
    const search = screen.getByTestId('model-search');
    fireEvent.change(search, { target: { value: 'glm' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(onSelectModel).toHaveBeenLastCalledWith('glm-5');
    expect(screen.queryByTestId('model-menu')).toBeNull();
  });

  it('模型菜单：点击外部或 Esc 关闭；“配置模型”回调 onOpenModelSettings', () => {
    const onOpenModelSettings = vi.fn();
    wrap(
      <Composer
        onSend={() => undefined}
        modelInfo={MODEL_INFO}
        onOpenModelSettings={onOpenModelSettings}
      />,
    );
    const trigger = screen.getByTestId('composer-model');

    fireEvent.click(trigger);
    expect(screen.getByTestId('model-menu')).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('model-menu')).toBeNull();

    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByTestId('model-search'), { key: 'Escape' });
    expect(screen.queryByTestId('model-menu')).toBeNull();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId('model-configure'));
    expect(onOpenModelSettings).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('model-menu')).toBeNull();
  });

  it('模型菜单：推理等级行含默认/Low/Medium/High，默认高亮；点击回调并关闭菜单', () => {
    const onSelectReasoningEffort = vi.fn();
    wrap(
      <Composer
        onSend={() => undefined}
        modelInfo={{ ...MODEL_INFO, reasoningEffort: '' }}
        onSelectReasoningEffort={onSelectReasoningEffort}
      />,
    );
    expect(screen.queryByTestId('model-effort-badge')).toBeNull();

    fireEvent.click(screen.getByTestId('composer-model'));
    const row = screen.getByTestId('model-reasoning-row');
    expect(row).toHaveTextContent('推理等级');
    const options = screen.getAllByTestId('reasoning-effort-option');
    expect(options.map((el) => el.dataset.effort)).toEqual(['default', 'low', 'medium', 'high']);
    expect(options[0]).toHaveAttribute('aria-pressed', 'true');
    expect(options[0]).toHaveClass('is-current');
    // 推理等级行位于模型列表与子智能体开关之间
    const menu = screen.getByTestId('model-menu');
    expect(within(menu).getByTestId('model-subagents-row')).toBeInTheDocument();

    fireEvent.click(options[2]);
    expect(onSelectReasoningEffort).toHaveBeenCalledWith('medium');
    expect(screen.queryByTestId('model-menu')).toBeNull();
  });

  it('模型触发器：已有推理等级时显示徽标，菜单内对应等级高亮', () => {
    wrap(
      <Composer
        onSend={() => undefined}
        modelInfo={{ ...MODEL_INFO, reasoningEffort: 'high' }}
        onSelectReasoningEffort={() => undefined}
      />,
    );
    const badge = screen.getByTestId('model-effort-badge');
    expect(badge).toHaveTextContent('推理 High');
    expect(badge).toHaveAttribute('title', '推理等级：High');

    fireEvent.click(screen.getByTestId('composer-model'));
    const options = screen.getAllByTestId('reasoning-effort-option');
    const high = options.find((el) => el.dataset.effort === 'high')!;
    expect(high).toHaveAttribute('aria-pressed', 'true');
    expect(high).toHaveClass('is-current');
    expect(options.find((el) => el.dataset.effort === 'default')).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  it('模型列表为空：触发器显示“选择模型”，打开后给出配置提示并可跳设置', () => {
    const onOpenModelSettings = vi.fn();
    wrap(
      <Composer
        onSend={() => undefined}
        modelInfo={{ model: '', provider: '', models: [] }}
        onOpenModelSettings={onOpenModelSettings}
      />,
    );
    const trigger = screen.getByTestId('composer-model');
    expect(trigger).toHaveTextContent('选择模型');
    expect(trigger).not.toHaveTextContent('200K');

    fireEvent.click(trigger);
    expect(screen.getByTestId('model-empty')).toHaveTextContent('还没有可用模型；在设置里配置模型服务');
    expect(screen.queryAllByTestId('model-option')).toHaveLength(0);
    fireEvent.click(screen.getByTestId('model-configure'));
    expect(onOpenModelSettings).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('model-menu')).toBeNull();
  });

  it('下拉打开时 Esc 在窗口任意位置也能关闭；两个下拉互斥', () => {
    wrap(<Composer onSend={() => undefined} modelInfo={MODEL_INFO} permissionMode="default" />);
    fireEvent.click(screen.getByTestId('composer-model'));
    expect(screen.getByTestId('model-menu')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('model-menu')).toBeNull();

    fireEvent.click(screen.getByTestId('composer-permission'));
    expect(screen.getByTestId('permission-menu')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('composer-model'));
    expect(screen.queryByTestId('permission-menu')).toBeNull();
    expect(screen.getByTestId('model-menu')).toBeInTheDocument();
  });
});

describe('Composer 子智能体开关与按会话草稿保留', () => {
  const MODEL_INFO = {
    model: 'deepseek-v4',
    provider: 'DeepSeek',
    models: ['deepseek-v4', 'kimi-k2', 'glm-5'],
    contextWindow: 200_000,
  };

  it('模型菜单底部子智能体开关：默认开启，点击只回调、不关闭菜单、不做乐观更新', () => {
    const onToggleSubagents = vi.fn();
    const onSelectModel = vi.fn();
    wrap(
      <Composer
        onSend={() => undefined}
        modelInfo={MODEL_INFO}
        onSelectModel={onSelectModel}
        onToggleSubagents={onToggleSubagents}
      />,
    );
    expect(screen.queryByTestId('subagents-off-chip')).toBeNull();

    fireEvent.click(screen.getByTestId('composer-model'));
    const row = screen.getByTestId('model-subagents-row');
    expect(row).toHaveTextContent('子智能体');
    expect(row).toHaveTextContent('允许主智能体派发子任务与团队协作');
    expect(row.querySelector('.mew-model-subagents-state')).toHaveTextContent('开启');
    expect(row).not.toHaveAttribute('title');

    const sw = screen.getByTestId('model-subagents-switch');
    expect(sw).toHaveAttribute('role', 'switch');
    expect(sw).toHaveAttribute('aria-label', '子智能体');
    expect(sw).toHaveAttribute('aria-checked', 'true');
    expect(sw).not.toBeDisabled();

    fireEvent.click(sw);
    expect(onToggleSubagents).toHaveBeenCalledTimes(1);
    expect(onToggleSubagents).toHaveBeenCalledWith(false);
    // 不关闭菜单；父级更新 prop 之前仍按受控值渲染为开启
    expect(screen.getByTestId('model-menu')).toBeInTheDocument();
    expect(screen.getByTestId('model-subagents-switch')).toHaveAttribute('aria-checked', 'true');

    // 开关不影响模型搜索与 Enter 选择
    const search = screen.getByTestId('model-search');
    fireEvent.change(search, { target: { value: 'kimi' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(screen.queryByTestId('model-menu')).toBeNull();
    expect(onSelectModel).toHaveBeenCalledWith('kimi-k2');
  });

  it('subagentsEnabled=false：底栏显示关闭提示 chip，开关 aria-checked=false 并请求开启', () => {
    const onToggleSubagents = vi.fn();
    wrap(
      <Composer
        onSend={() => undefined}
        modelInfo={MODEL_INFO}
        subagentsEnabled={false}
        onToggleSubagents={onToggleSubagents}
      />,
    );
    const chip = screen.getByTestId('subagents-off-chip');
    expect(chip).toHaveTextContent('子智能体已关闭');
    expect(chip).toHaveAttribute(
      'title',
      '子智能体与团队工具已关闭；可在模型菜单中开启',
    );

    fireEvent.click(screen.getByTestId('composer-model'));
    const row = screen.getByTestId('model-subagents-row');
    expect(row.querySelector('.mew-model-subagents-state')).toHaveTextContent('关闭');
    const sw = screen.getByTestId('model-subagents-switch');
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(sw).not.toBeDisabled();

    fireEvent.click(sw);
    expect(onToggleSubagents).toHaveBeenCalledTimes(1);
    expect(onToggleSubagents).toHaveBeenCalledWith(true);
    expect(screen.getByTestId('model-menu')).toBeInTheDocument();
    expect(screen.getByTestId('model-subagents-switch')).toHaveAttribute('aria-checked', 'false');
  });

  it('disabled 时子智能体开关禁用且不回调；流式中提示下一轮生效', () => {
    const onToggleSubagents = vi.fn();
    const { rerender } = wrap(
      <Composer
        onSend={() => undefined}
        modelInfo={MODEL_INFO}
        onToggleSubagents={onToggleSubagents}
        disabled
      />,
    );
    fireEvent.click(screen.getByTestId('composer-model'));
    const disabledSwitch = screen.getByTestId('model-subagents-switch');
    expect(disabledSwitch).toBeDisabled();
    fireEvent.click(disabledSwitch);
    expect(onToggleSubagents).not.toHaveBeenCalled();
    expect(screen.getByTestId('model-menu')).toBeInTheDocument();

    rerender(
      <MantineProvider>
        <Composer
          onSend={() => undefined}
          modelInfo={MODEL_INFO}
          onToggleSubagents={onToggleSubagents}
          streaming
          onStop={() => undefined}
        />
      </MantineProvider>,
    );
    const row = screen.getByTestId('model-subagents-row');
    expect(row).toHaveAttribute('title', '切换将在下一轮工具调用生效');
    const streamingSwitch = screen.getByTestId('model-subagents-switch');
    expect(streamingSwitch).not.toBeDisabled();
    fireEvent.click(streamingSwitch);
    expect(onToggleSubagents).toHaveBeenCalledWith(false);
    expect(screen.getByTestId('model-menu')).toBeInTheDocument();
  });

  it('draftKey 切换 A→B→A：各会话草稿分别保留，切回恢复并聚焦输入框', () => {
    const { rerender } = wrap(<Composer onSend={() => undefined} draftKey="sess-a" />);
    fireEvent.change(getInput(), { target: { value: 'A 的草稿' } });

    // 切走前打开模型菜单：切会话应顺带收起浮层
    fireEvent.click(screen.getByTestId('composer-model'));
    expect(screen.getByTestId('model-menu')).toBeInTheDocument();

    rerender(
      <MantineProvider>
        <Composer onSend={() => undefined} draftKey="sess-b" />
      </MantineProvider>,
    );
    expect(screen.queryByTestId('model-menu')).toBeNull();
    expect(getInput().value).toBe('');
    expect(getInput()).toHaveFocus();

    fireEvent.change(getInput(), { target: { value: 'B 的草稿' } });
    rerender(
      <MantineProvider>
        <Composer onSend={() => undefined} draftKey="sess-a" />
      </MantineProvider>,
    );
    expect(getInput().value).toBe('A 的草稿');
    expect(getInput()).toHaveFocus();

    rerender(
      <MantineProvider>
        <Composer onSend={() => undefined} draftKey="sess-b" />
      </MantineProvider>,
    );
    expect(getInput().value).toBe('B 的草稿');
    expect(getInput()).toHaveFocus();
  });

  it('禁用态切会话不抢焦点', () => {
    const { rerender } = wrap(
      <Composer onSend={() => undefined} draftKey="sess-a" disabled />,
    );
    expect(getInput()).not.toHaveFocus();
    rerender(
      <MantineProvider>
        <Composer onSend={() => undefined} draftKey="sess-b" disabled />
      </MantineProvider>,
    );
    expect(getInput()).not.toHaveFocus();
  });

  it('成功发送后清空该会话草稿：发送在途切走再切回也为空', async () => {
    let resolveSend!: (accepted: boolean) => void;
    const onSend = vi.fn(
      (_text: string) =>
        new Promise<boolean>((resolve) => {
          resolveSend = resolve;
        }),
    );
    const { rerender } = wrap(<Composer onSend={onSend} draftKey="sess-a" />);
    fireEvent.change(getInput(), { target: { value: '发出去' } });
    fireEvent.keyDown(getInput(), { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('发出去');
    expect(getInput().value).toBe('');

    // 发送在途时切到 B：A 的草稿不应被当作未发送保留
    rerender(
      <MantineProvider>
        <Composer onSend={onSend} draftKey="sess-b" />
      </MantineProvider>,
    );
    expect(getInput().value).toBe('');
    fireEvent.change(getInput(), { target: { value: 'B 的草稿' } });

    await act(async () => {
      resolveSend(true);
      await Promise.resolve();
    });
    expect(getInput().value).toBe('B 的草稿');

    rerender(
      <MantineProvider>
        <Composer onSend={onSend} draftKey="sess-a" />
      </MantineProvider>,
    );
    expect(getInput().value).toBe('');
  });

  it('发送失败时草稿保留：切走再切回仍能恢复', async () => {
    const onSend = vi.fn().mockResolvedValue(false);
    const { rerender } = wrap(<Composer onSend={onSend} draftKey="sess-a" />);
    fireEvent.change(getInput(), { target: { value: '别丢了我' } });
    fireEvent.keyDown(getInput(), { key: 'Enter' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(getInput().value).toBe('别丢了我');

    rerender(
      <MantineProvider>
        <Composer onSend={onSend} draftKey="sess-b" />
      </MantineProvider>,
    );
    expect(getInput().value).toBe('');
    rerender(
      <MantineProvider>
        <Composer onSend={onSend} draftKey="sess-a" />
      </MantineProvider>,
    );
    expect(getInput().value).toBe('别丢了我');
  });

  it('失败时已切到其他会话：草稿留存到原会话，不覆盖当前输入', async () => {
    let resolveSend!: (accepted: boolean) => void;
    const onSend = vi.fn(
      (_text: string) =>
        new Promise<boolean>((resolve) => {
          resolveSend = resolve;
        }),
    );
    const { rerender } = wrap(<Composer onSend={onSend} draftKey="sess-a" />);
    fireEvent.change(getInput(), { target: { value: 'A 待发' } });
    fireEvent.keyDown(getInput(), { key: 'Enter' });

    rerender(
      <MantineProvider>
        <Composer onSend={onSend} draftKey="sess-b" />
      </MantineProvider>,
    );
    fireEvent.change(getInput(), { target: { value: 'B 正在写' } });

    await act(async () => {
      resolveSend(false);
      await Promise.resolve();
    });
    expect(getInput().value).toBe('B 正在写');

    rerender(
      <MantineProvider>
        <Composer onSend={onSend} draftKey="sess-a" />
      </MantineProvider>,
    );
    expect(getInput().value).toBe('A 待发');

    rerender(
      <MantineProvider>
        <Composer onSend={onSend} draftKey="sess-b" />
      </MantineProvider>,
    );
    expect(getInput().value).toBe('B 正在写');
  });
});

describe('Composer 空态示例 prompt 种子（seedText）', () => {
  type Seed = { text: string; nonce: number };

  type SeedProps = {
    onSend?: (text: string, images?: unknown[]) => Promise<boolean> | boolean | void;
    draftKey?: string;
    seedText?: Seed;
    disabled?: boolean;
  };

  function composer(props: SeedProps) {
    return (
      <MantineProvider>
        <Composer onSend={props.onSend ?? (() => undefined)} {...props} />
      </MantineProvider>
    );
  }

  /** 保持同一树结构地 rerender（避免外层 wrapper 变化导致组件被卸载重挂）。 */
  function mount(props: SeedProps) {
    const result = render(composer(props));
    return { ...result, rerender: (next: SeedProps) => result.rerender(composer(next)) };
  }

  const PROMPT = '写一个单元测试并跑通';

  it('seedText.nonce 变化时把示例文案填入草稿并聚焦输入框，不自动发送', () => {
    const onSend = vi.fn();
    const { rerender } = mount({ onSend, draftKey: 'sess-a' });
    expect(getInput().value).toBe('');

    rerender({ onSend, draftKey: 'sess-a', seedText: { text: PROMPT, nonce: 1 } });
    expect(getInput().value).toBe(PROMPT);
    expect(getInput()).toHaveFocus();
    expect(onSend).not.toHaveBeenCalled();

    // 光标落在末尾，可直接继续输入/回车发送
    fireEvent.keyDown(getInput(), { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith(PROMPT);
  });

  it('同一 nonce 不覆盖用户已修改的草稿；nonce 递增（重复点示例）重新填入', () => {
    const { rerender } = mount({ draftKey: 'sess-a', seedText: { text: PROMPT, nonce: 1 } });
    expect(getInput().value).toBe(PROMPT);
    fireEvent.change(getInput(), { target: { value: '我自己改的' } });

    // 父层重渲染导致 seedText 是新对象但 nonce 未变：不覆盖用户输入
    rerender({ draftKey: 'sess-a', seedText: { text: PROMPT, nonce: 1 } });
    expect(getInput().value).toBe('我自己改的');

    // 用户改完后再次点击另一条示例：nonce 变化 → 重新填入
    rerender({
      draftKey: 'sess-a',
      seedText: { text: '检查当前工作区的改动并总结', nonce: 2 },
    });
    expect(getInput().value).toBe('检查当前工作区的改动并总结');
    expect(getInput()).toHaveFocus();
  });

  it('只填文字、保留已选图片附件：发送时文本与图片一起带上', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    const { rerender } = mount({ onSend, draftKey: 'sess-a' });
    const input = getInput();
    const file = new File(['hello-png'], 'shot.png', { type: 'image/png' });
    fireEvent(
      input,
      createEvent.paste(input, {
        clipboardData: {
          items: [{ kind: 'file', type: file.type, getAsFile: () => file }],
          files: [file],
          getData: () => '',
        },
      }),
    );
    await screen.findByTestId('composer-image');

    rerender({ onSend, draftKey: 'sess-a', seedText: { text: PROMPT, nonce: 1 } });
    expect(getInput().value).toBe(PROMPT);
    expect(screen.getByTestId('composer-image')).toBeInTheDocument();

    fireEvent.keyDown(getInput(), { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith(PROMPT, [
      { media_type: 'image/png', data: 'aGVsbG8tcG5n' },
    ]);
  });

  it('禁用态填入示例但不抢焦点；切走再切回仍保留该会话草稿', () => {
    const { rerender } = mount({
      draftKey: 'sess-a',
      disabled: true,
      seedText: { text: PROMPT, nonce: 1 },
    });
    expect(getInput().value).toBe(PROMPT);
    expect(getInput()).not.toHaveFocus();

    rerender({ draftKey: 'sess-b', disabled: true });
    expect(getInput().value).toBe('');
    rerender({ draftKey: 'sess-a', disabled: false });
    expect(getInput().value).toBe(PROMPT);
  });
});

describe('Composer 输入框上下拖拽（上边缘手柄）', () => {
  beforeEach(() => {
    window.localStorage.clear();
    if (typeof (window as unknown as { PointerEvent?: unknown }).PointerEvent === 'undefined') {
      class PointerEventPolyfill extends MouseEvent {
        pointerId: number;
        pointerType: string;
        constructor(type: string, init: PointerEventInit = {}) {
          super(type, init);
          this.pointerId = init.pointerId ?? 0;
          this.pointerType = init.pointerType ?? 'mouse';
        }
      }
      vi.stubGlobal('PointerEvent', PointerEventPolyfill);
    }
  });

  afterEach(() => {
    document.body.classList.remove('mew-resizing-vertical');
    window.localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('拖拽中直接改 textarea 高度、松手才写偏好；上限 520；双击复位 104', () => {
    wrap(<Composer onSend={() => undefined} />);
    const handle = screen.getByTestId('composer-resize');
    const input = getInput();
    const max = Math.min(520, Math.round(window.innerHeight * 0.62));

    expect(handle).toHaveAttribute('role', 'separator');
    expect(handle).toHaveAttribute('aria-orientation', 'horizontal');
    expect(handle).toHaveAttribute('aria-valuenow', '104');
    expect(handle).toHaveAttribute('aria-valuemin', '56');
    expect(handle).toHaveAttribute('aria-valuemax', String(max));
    expect(handle).toHaveAttribute('tabindex', '0');
    expect(input.style.height).toBe('104px');

    fireEvent.pointerDown(handle, { button: 0, clientY: 300, pointerId: 1 });
    expect(document.body.classList.contains('mew-resizing-vertical')).toBe(true);
    fireEvent.pointerMove(window, { clientY: 200 });
    expect(input.style.height).toBe('204px');
    expect(handle).toHaveAttribute('aria-valuenow', '204');
    // 拖拽中不写偏好（避免每次 move 触发整页重渲染）。
    expect(window.localStorage.getItem('mewcode.prefs')).toBeNull();

    // 向上拖到极限：最多 min(520, 62vh)。
    fireEvent.pointerMove(window, { clientY: -9999 });
    expect(input.style.height).toBe(`${max}px`);
    // 向下拖到极限：最小 56。
    fireEvent.pointerMove(window, { clientY: 9999 });
    expect(input.style.height).toBe('56px');

    fireEvent.pointerMove(window, { clientY: 200 });
    fireEvent.pointerUp(window);
    expect(document.body.classList.contains('mew-resizing-vertical')).toBe(false);
    const prefs = JSON.parse(window.localStorage.getItem('mewcode.prefs') ?? '{}') as {
      composerHeight?: number;
    };
    expect(prefs.composerHeight).toBe(204);
    expect(handle).toHaveAttribute('aria-valuenow', '204');
    expect(input.style.height).toBe('204px');

    // 松手后的 move 不再生效。
    fireEvent.pointerMove(window, { clientY: 50 });
    expect(input.style.height).toBe('204px');

    fireEvent.doubleClick(handle);
    expect(handle).toHaveAttribute('aria-valuenow', '104');
    expect(input.style.height).toBe('104px');
    expect(
      (JSON.parse(window.localStorage.getItem('mewcode.prefs') ?? '{}') as { composerHeight?: number })
        .composerHeight,
    ).toBe(104);
  });

  it('键盘 ↑/↓/Home/End 调整（Shift 60）；window blur 取消拖拽并提交当前高度', () => {
    wrap(<Composer onSend={() => undefined} />);
    const handle = screen.getByTestId('composer-resize');
    const input = getInput();
    const max = Math.min(520, Math.round(window.innerHeight * 0.62));

    fireEvent.keyDown(handle, { key: 'ArrowUp' });
    expect(handle).toHaveAttribute('aria-valuenow', '124');
    expect(input.style.height).toBe('124px');
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    expect(handle).toHaveAttribute('aria-valuenow', '104');
    fireEvent.keyDown(handle, { key: 'ArrowUp', shiftKey: true });
    expect(handle).toHaveAttribute('aria-valuenow', '164');
    fireEvent.keyDown(handle, { key: 'Home' });
    expect(handle).toHaveAttribute('aria-valuenow', '56');
    fireEvent.keyDown(handle, { key: 'End' });
    expect(handle).toHaveAttribute('aria-valuenow', String(max));

    fireEvent.pointerDown(handle, { button: 0, clientY: 400, pointerId: 2 });
    fireEvent.pointerMove(window, { clientY: 300 });
    fireEvent.blur(window);
    expect(document.body.classList.contains('mew-resizing-vertical')).toBe(false);
    // 起始高度已是上限 max，向上拖仍被夹在 max；失焦时提交并落盘。
    expect(handle).toHaveAttribute('aria-valuenow', String(max));
    expect(
      (JSON.parse(window.localStorage.getItem('mewcode.prefs') ?? '{}') as { composerHeight?: number })
        .composerHeight,
    ).toBe(max);
  });
});
