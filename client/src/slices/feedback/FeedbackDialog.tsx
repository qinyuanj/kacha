// 反馈切片弹窗：只读取切片上下文（窄端口 + 只读环境上下文 + 共享回执），不依赖 ShellPort 或 UiStore。
import { useEffect, useRef, useState } from 'react';
import type { DiagnosticsPackOutcome, FeedbackAttachment, FeedbackAuthStatus, FeedbackDiagnosticsPort, FeedbackMediaPort, FeedbackOutcome, FeedbackPort, FeedbackSpec } from './ports';
import { FEEDBACK_AUTH_REQUIRED, FEEDBACK_CATEGORIES, FEEDBACK_MAX_SCREENSHOTS as MAX_SCREENSHOTS, FEEDBACK_TOKEN_NOTICE, FEEDBACK_TOKEN_SCOPE, feedbackCategoryLabel } from '../../core/feedback';
import { CloseIcon } from '../../ui/icons';
import { closeOnBackdrop, useModalFocus } from '../../ui/useModalFocus';
import { useFeedbackAuth } from './useFeedbackAuth';
import { FeedbackMineView } from './FeedbackMineView';
import { useFeedbackView } from './context';
import {
  feedbackAttachmentSummary, feedbackClipboardText, feedbackDismiss, feedbackMessage, feedbackModalClass,
  feedbackSpecOf, feedbackSubmitterLabel, formatSystemLabel, formatVersionLabel, screenshotError, type FeedbackTab,
} from './view';

function isFailure(outcome: FeedbackOutcome): boolean {
  return !outcome.ok;
}

async function attachmentOf(file: File): Promise<FeedbackAttachment> {
  let bytes: Uint8Array;
  if (typeof file.arrayBuffer === 'function') {
    bytes = new Uint8Array(await file.arrayBuffer());
  } else {
    bytes = await new Promise<Uint8Array>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('读取截图失败'));
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.readAsArrayBuffer(file);
    });
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return { name: file.name, content_type: file.type, data: btoa(binary) };
}

type FeedbackStep = 'form' | 'preview' | 'receipt';
type Setter<T> = (next: T | ((current: T) => T)) => void;

async function addScreenshots(files: File[], current: FeedbackAttachment[], setScreenshots: Setter<FeedbackAttachment[]>, setAttachmentError: Setter<string>): Promise<void> {
  if (files.length === 0) return;
  if (current.length + files.length > MAX_SCREENSHOTS) {
    setAttachmentError('最多 5 张截图，请删掉多余的再添加');
    return;
  }
  for (const file of files) {
    const error = screenshotError(file);
    if (error) {
      setAttachmentError(error);
      return;
    }
  }
  const added = await Promise.all(files.map(attachmentOf));
  setScreenshots((items) => [...items, ...added].slice(0, MAX_SCREENSHOTS));
  setAttachmentError('');
}

async function pickScreenshots(media: FeedbackMediaPort, add: (files: File[]) => Promise<void>, setAttachmentError: Setter<string>): Promise<void> {
  try {
    await add(await media.pickImages(true));
  } catch {
    setAttachmentError('选择截图失败，请重新选择 PNG/JPG 图片');
  }
}

async function pasteScreenshots(event: React.ClipboardEvent, add: (files: File[]) => Promise<void>): Promise<void> {
  const files = Array.from(event.clipboardData?.files ?? []);
  if (files.length === 0 && event.clipboardData?.items) {
    for (const item of Array.from(event.clipboardData.items)) {
      const file = item.getAsFile?.();
      if (file) files.push(file);
    }
  }
  if (files.length === 0) return;
  event.preventDefault();
  await add(files);
}

async function toggleDiagnostics(diagnostics: FeedbackDiagnosticsPort, pressed: boolean, setPack: Setter<FeedbackAttachment | null>, setAttachmentError: Setter<string>): Promise<void> {
  if (!pressed) {
    setPack(null);
    setAttachmentError('');
    return;
  }
  const result: DiagnosticsPackOutcome = await diagnostics.diagnosticsPack();
  if (result.kind === 'failed') {
    setPack(null);
    setAttachmentError(result.message || '诊断包生成失败，请重试');
    return;
  }
  setPack({ name: result.name, content_type: result.contentType, data: result.data });
  setAttachmentError('');
}

async function sendFeedback(feedbackPort: Pick<FeedbackPort, 'send'>, request: FeedbackSpec, sending: boolean, setSending: Setter<boolean>, setOutcome: Setter<FeedbackOutcome | null>, setStep: Setter<FeedbackStep>, setSubmittedSpec: Setter<FeedbackSpec | null>, onSent?: (outcome: FeedbackOutcome) => void): Promise<void> {
  if (sending) return;
  setSending(true);
  setSubmittedSpec(request);
  try {
    const result = await feedbackPort.send(request);
    setOutcome(result);
    setStep('receipt');
    onSent?.(result);
  } finally {
    setSending(false);
  }
}

interface FeedbackFormProps {
  title: string; setTitle: Setter<string>;
  category: string; setCategory: Setter<string>;
  body: string; setBody: Setter<string>;
  auth: FeedbackAuthStatus; authBusy: boolean; authUrl: string; authMessage: string; onAuthStart(): void;
  screenshots: FeedbackAttachment[]; setScreenshots: Setter<FeedbackAttachment[]>;
  diagnosticsPack: FeedbackAttachment | null; attachmentError: string;
  onPick(): void; onToggleDiagnostics(pressed: boolean): void;
  onClose(): void; onPreview(): void;
}

interface FeedbackAuthRowProps {
  auth: FeedbackAuthStatus; busy: boolean; url: string; message: string; onStart(): void;
}

function FeedbackAuthRow(props: FeedbackAuthRowProps) {
  return (
    <div className='form-row feedback-auth'>
      {props.auth.authorized ? (
        <span className='form-row-hint'>
          {props.auth.user_name && props.auth.user_id
            ? `将以 ${props.auth.user_name}（ID: ${props.auth.user_id}）的身份提交反馈。`
            : '已完成授权，将以 Gitea 账号身份提交反馈。'}
        </span>
      ) : (
        <>
          <button type='button' onClick={props.onStart} disabled={props.busy || props.auth.pending}>{props.auth.pending ? '等待授权…' : '一键授权 Gitea'}</button>
          <span className='form-row-hint'>授权凭据仅保存在本机，用于直接提交反馈。</span>
          {(props.message || props.auth.message) && <span className='form-error modal-foot-note' role='alert'>{props.message || props.auth.message}</span>}
          {props.url && <a href={props.url} target='_blank' rel='noreferrer'>打开授权页面</a>}
        </>
      )}
    </div>
  );
}

function FeedbackForm(props: FeedbackFormProps) {
  return (
    <>
      <label className='form-row'>
        <span className='form-row-label'>标题（可选）</span>
        <input value={props.title} onChange={(event) => props.setTitle(event.target.value)} />
      </label>
      <label className='form-row'>
        <span className='form-row-label'>分类</span>
        <select value={props.category} onChange={(event) => props.setCategory(event.target.value)}>{FEEDBACK_CATEGORIES.map((item) => <option key={item.code} value={item.code}>{item.label}</option>)}</select>
      </label>
      <label className='form-row'>
        <span className='form-row-label'>正文</span>
        <textarea value={props.body} onChange={(event) => props.setBody(event.target.value)} rows={8} />
      </label>
      <FeedbackAuthRow auth={props.auth} busy={props.authBusy} url={props.authUrl} message={props.authMessage} onStart={props.onAuthStart} />
      <div className='form-row feedback-pick-row'>
        <span className='form-row-label'>截图（可粘贴，0–5 张 PNG/JPG，单张 ≤10MB）</span>
        <button type='button' onClick={props.onPick}>选择截图</button>
      </div>
      {props.screenshots.length > 0 && (
        <ul className='feedback-attachments'>
          {props.screenshots.map((shot, index) => (
            <li className='feedback-attachment' key={`${shot.name}-${index}`}>
              <span className='feedback-attachment-name'>{shot.name}</span>
              <button className='feedback-attachment-remove' type='button' aria-label={`移除 ${shot.name}`} onClick={() => props.setScreenshots((items) => items.filter((_, i) => i !== index))}>移除</button>
            </li>
          ))}
        </ul>
      )}
      <div className='form-row feedback-actions'>
        <button type='button' aria-pressed={props.diagnosticsPack !== null} onClick={() => props.onToggleDiagnostics(props.diagnosticsPack === null)}>
          {props.diagnosticsPack ? '取消附带脱敏诊断包' : '附带脱敏诊断包'}
        </button>
        <span className='form-row-hint'>仅版本、平台、运行状态与脱敏日志；不含密钥、凭据、主机名或画板内容。</span>
      </div>
      {props.attachmentError && <div className='form-alert form-alert-error' role='alert'>{props.attachmentError}</div>}
      <div className='modal-foot'>
        {!props.auth.authorized && <span className='form-error modal-foot-note' role='alert'>{FEEDBACK_AUTH_REQUIRED}</span>}
        <button onClick={props.onClose}>取消</button>
        <button className='primary' onClick={props.onPreview} disabled={!props.body.trim() || !props.auth.authorized}>预览</button>
      </div>
    </>
  );
}

interface FeedbackPreviewProps {
  title: string; setTitle: Setter<string>;
  category: string; setCategory: Setter<string>;
  body: string; setBody: Setter<string>;
  spec: FeedbackSpec; submitter: string; attachmentSummary: string;
  sending: boolean; onBack(): void; onClose(): void; onSend(): void;
}

function FeedbackPreview(props: FeedbackPreviewProps) {
  return (
    <>
      <div className='feedback-preview'>
        {/* 可编辑控件一律绑定原始值：绑脱敏值会让用户看到「<已隐藏>」，一编辑又把原文写回 state，
            输入框随即回弹（#229 复审必修 1）。 */}
        <label className='form-row'>
          <span className='form-row-label'>标题（可选）</span>
          <input value={props.title} onChange={(event) => props.setTitle(event.target.value)} />
        </label>
        <label className='form-row'>
          <span className='form-row-label'>分类</span>
          <select value={props.category} onChange={(event) => props.setCategory(event.target.value)}>{FEEDBACK_CATEGORIES.map((item) => <option key={item.code} value={item.code}>{item.label}</option>)}</select>
        </label>
        <label className='form-row'>
          <span className='form-row-label'>正文（可修改）</span>
          <textarea value={props.body} onChange={(event) => props.setBody(event.target.value)} rows={6} />
        </label>
        <div className='feedback-preview-submit feedback-summary'>
          <p className='feedback-preview-heading'>将要提交的内容（已脱敏，不可在此修改）</p>
          <p className='feedback-line'>标题：{props.spec.title || '（无）'}</p>
          <p className='feedback-line'>分类：{feedbackCategoryLabel(props.spec.category)}</p>
          <p className='feedback-line'>正文：{props.spec.body}</p>
          <p className='feedback-preview-meta'>附带环境信息：版本 {formatVersionLabel(props.spec.version, props.spec.build)}、系统 {formatSystemLabel(props.spec.os)}、当前画板 {props.spec.board_name || '（未打开画板）'}；只含画板名字，不含路径或密钥。</p>
          <p className='feedback-token-notice'>{FEEDBACK_TOKEN_NOTICE}</p>
          <p className='feedback-token-scope'>{FEEDBACK_TOKEN_SCOPE}</p>
          <p className='feedback-line'>提交者：{props.submitter}</p>
          <p className='feedback-line'>附件摘要：{props.attachmentSummary}。</p>
        </div>
      </div>
      <div className='modal-foot'>
        <button disabled={props.sending} onClick={props.onBack}>返回修改</button>
        <button disabled={props.sending} onClick={props.onClose}>取消</button>
        <button className='primary' disabled={props.sending} onClick={props.onSend}>确认发送</button>
      </div>
    </>
  );
}

interface FeedbackSuccessProps { outcome: FeedbackOutcome; onClose(): void; }

function FeedbackSuccess({ outcome, onClose }: FeedbackSuccessProps) {
  return (
    <>
      <div className='feedback-receipt'>
        <p className='feedback-receipt-title'>已提交 {outcome.number ? <a href={outcome.url} target='_blank' rel='noreferrer'>#{outcome.number}</a> : ''}</p>
        {outcome.url && <p className='feedback-url'>{outcome.url}</p>}
      </div>
      <div className='modal-foot'>
        <button className='primary' onClick={onClose}>关闭</button>
      </div>
    </>
  );
}

interface FeedbackFailureProps {
  outcome: FeedbackOutcome; copied: boolean; sending: boolean;
  onClose(): void; onEditAgain(): void; onCopy(): void; onRetry(): void; onReauth(): void;
}

function FeedbackFailure(props: FeedbackFailureProps) {
  return (
    <>
      <div className='form-alert form-alert-error' role='alert'><p>{feedbackMessage(props.outcome)}</p></div>
      {props.outcome.url && (
        <p className='feedback-return-link'>返回链接：<a href={props.outcome.url} target='_blank' rel='noreferrer'>{props.outcome.number ? `#${props.outcome.number}` : '查看反馈'}</a></p>
      )}
      <div className='modal-foot'>
        <button onClick={props.onClose}>关闭</button>
        <button onClick={props.onEditAgain}>返回修改</button>
        <button disabled={props.copied} onClick={props.onCopy}>{props.copied ? '已复制内容' : '复制内容'}</button>
        {props.outcome.kind === 'unauthorized'
          ? <button className='primary' disabled={props.sending} onClick={props.onReauth}>重新授权 Gitea</button>
          : props.outcome.kind !== 'duplicate' && <button className='primary' disabled={props.sending} onClick={props.onRetry}>重试</button>}
      </div>
    </>
  );
}

interface FeedbackReceiptProps {
  outcome: FeedbackOutcome; copied: boolean; sending: boolean;
  onClose(): void; onEditAgain(): void; onCopy(): void; onRetry(): void; onReauth(): void;
}

function FeedbackReceipt(props: FeedbackReceiptProps) {
  if (isFailure(props.outcome)) return <FeedbackFailure {...props} />;
  return <FeedbackSuccess outcome={props.outcome} onClose={props.onClose} />;
}



function refreshAfterSend(result: FeedbackOutcome, activate: () => void, refresh: (force?: boolean) => Promise<void>): void {
  if (result.ok) {
    activate();
    void refresh(true);
  }
}

function useFeedbackDialogTab(initialUnread: number, authorized: boolean, sending: boolean, activate: () => void, refresh: (force?: boolean) => Promise<void>) {
  const [tab, setTab] = useState<FeedbackTab>(() => initialUnread > 0 ? 'mine' : 'submit');
  const [touched, setTouched] = useState(false);
  const wasAuthorized = useRef(authorized);
  useEffect(() => {
    if (authorized && !wasAuthorized.current) {
      activate();
      void refresh(false);
    }
    wasAuthorized.current = authorized;
  }, [authorized, activate, refresh]);
  useEffect(() => {
    if (!touched && initialUnread > 0) setTab('mine');
  }, [initialUnread, touched]);
  const select = (next: FeedbackTab) => {
    if (sending) return;
    setTouched(true);
    setTab(next);
    if (next === 'mine') activate();
  };
  return { tab, select };
}

function FeedbackDialogTabs({ tab, unreadCount, sending, showMine, onSelect }: { tab: FeedbackTab; unreadCount: number; sending: boolean; showMine: boolean; onSelect(next: FeedbackTab): void }) {
  return (
    <div className='feedback-tabs' role='tablist' aria-label='反馈视图'>
      <button type='button' role='tab' aria-selected={tab === 'submit'} className={tab === 'submit' ? 'is-active' : ''} disabled={sending} onClick={() => onSelect('submit')}>提交反馈</button>
      {showMine && (
        <button type='button' role='tab' aria-selected={tab === 'mine'} className={tab === 'mine' ? 'is-active' : ''} disabled={sending} onClick={() => onSelect('mine')}>
          我的反馈{unreadCount > 0 && <span className='feedback-tab-badge' aria-label={`${unreadCount} 条未读`}>{unreadCount}</span>}
        </button>
      )}
    </div>
  );
}

interface FeedbackSubmitPanelsProps {
  step: FeedbackStep; outcome: FeedbackOutcome | null; copied: boolean; sending: boolean;
  title: string; setTitle: Setter<string>; category: string; setCategory: Setter<string>; body: string; setBody: Setter<string>;
  screenshots: FeedbackAttachment[]; setScreenshots: Setter<FeedbackAttachment[]>; diagnosticsPack: FeedbackAttachment | null; attachmentError: string;
  auth: FeedbackAuthStatus; authBusy: boolean; authUrl: string; authMessage: string; onAuthStart(): void;
  spec: FeedbackSpec; submitter: string; attachmentSummary: string; submittedSpec: FeedbackSpec | null;
  onPick(): void; onToggleDiagnostics(pressed: boolean): void; onClose(): void; setStep: Setter<FeedbackStep>;
  onSend(request: FeedbackSpec): void; onEditAgain(): void; onCopy(): void; onReauth(): void;
}

function FeedbackSubmitPanels(props: FeedbackSubmitPanelsProps) {
  return (
    <>
      {props.step === 'form' && <FeedbackForm title={props.title} setTitle={props.setTitle} category={props.category} setCategory={props.setCategory} body={props.body} setBody={props.setBody} screenshots={props.screenshots} setScreenshots={props.setScreenshots} diagnosticsPack={props.diagnosticsPack} attachmentError={props.attachmentError} onPick={props.onPick} onToggleDiagnostics={props.onToggleDiagnostics} auth={props.auth} authBusy={props.authBusy} authUrl={props.authUrl} authMessage={props.authMessage} onAuthStart={props.onAuthStart} onClose={props.onClose} onPreview={() => props.setStep('preview')} />}
      {props.step === 'preview' && <FeedbackPreview title={props.title} setTitle={props.setTitle} category={props.category} setCategory={props.setCategory} body={props.body} setBody={props.setBody} spec={props.spec} submitter={props.submitter} attachmentSummary={props.attachmentSummary} sending={props.sending} onBack={() => props.setStep('form')} onClose={props.onClose} onSend={() => props.onSend(props.spec)} />}
      {props.step === 'receipt' && props.outcome && <FeedbackReceipt outcome={props.outcome} copied={props.copied} sending={props.sending} onClose={props.onClose} onEditAgain={props.onEditAgain} onCopy={props.onCopy} onRetry={() => props.onSend(props.submittedSpec ?? props.spec)} onReauth={props.onReauth} />}
    </>
  );
}

export function FeedbackDialog() {
  const view = useFeedbackView();
  const { feedback, diagnostics, media, version, build, boardName, receipts, closeDialog: onClose } = view;
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState<string>(FEEDBACK_CATEGORIES[0].code);
  const [body, setBody] = useState('');
  const authView = useFeedbackAuth(feedback);
  const [screenshots, setScreenshots] = useState<FeedbackAttachment[]>([]);
  const [diagnosticsPack, setDiagnosticsPack] = useState<FeedbackAttachment | null>(null);
  const [attachmentError, setAttachmentError] = useState('');
  const [step, setStep] = useState<FeedbackStep>('form');
  const [outcome, setOutcome] = useState<FeedbackOutcome | null>(null);
  const [sending, setSending] = useState(false);
  const [submittedSpec, setSubmittedSpec] = useState<FeedbackSpec | null>(null);
  const [copied, setCopied] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const dismiss = feedbackDismiss(sending, onClose);
  const modalProps = useModalFocus({ onClose: dismiss, initialFocusRef: closeRef });
  const activateReceipts = receipts.activate;
  const refreshReceipts = receipts.refresh;
  const clearReceipts = receipts.clear;
  const feedbackEnabled = view.enabled;
  const { tab, select: selectTab } = useFeedbackDialogTab(feedbackEnabled ? receipts.unreadCount : 0, authView.auth.authorized, sending, activateReceipts, refreshReceipts);
  const spec = feedbackSpecOf({ title, category, body, version, build, boardName, screenshots, diagnosticsPack }, navigator.userAgent);
  const submitter = feedbackSubmitterLabel(authView.auth);
  const attachmentSummary = feedbackAttachmentSummary(screenshots, diagnosticsPack);
  const add = (files: File[]) => addScreenshots(files, screenshots, setScreenshots, setAttachmentError);
  const pick = () => pickScreenshots(media, add, setAttachmentError);
  const paste = (event: React.ClipboardEvent) => pasteScreenshots(event, add);
  const toggle = (pressed: boolean) => toggleDiagnostics(diagnostics, pressed, setDiagnosticsPack, setAttachmentError);
  const send = (request: FeedbackSpec) => sendFeedback(feedback, request, sending, setSending, setOutcome, setStep, setSubmittedSpec, (result) => refreshAfterSend(result, activateReceipts, refreshReceipts));
  const editAgain = () => { setOutcome(null); setCopied(false); setStep('form'); };
  const reauth = () => { clearReceipts(); authView.restart(); editAgain(); };
  const copyContent = () => { void media.copyText(feedbackClipboardText(submittedSpec ?? spec, submitter)).then(() => setCopied(true)); };

  return (
    <div className='modal-backdrop' onMouseDown={(event) => closeOnBackdrop(event, dismiss)}>
      <div {...modalProps} className={feedbackModalClass(tab)} aria-labelledby='feedback-title' onPaste={(event) => void paste(event)}>
        <div className='modal-head'>
          <h2 id='feedback-title'>反馈</h2>
          <button ref={closeRef} className='icon-button' aria-label='关闭反馈' disabled={sending} onClick={onClose}><CloseIcon /></button>
        </div>
        <FeedbackDialogTabs tab={tab} unreadCount={receipts.unreadCount} sending={sending} showMine={feedbackEnabled} onSelect={selectTab} />
        {tab === 'mine' && feedbackEnabled
          ? <FeedbackMineView receipts={receipts} version={version} onGoSubmit={() => selectTab('submit')} />
          : <FeedbackSubmitPanels step={step} outcome={outcome} copied={copied} sending={sending} title={title} setTitle={setTitle} category={category} setCategory={setCategory} body={body} setBody={setBody} screenshots={screenshots} setScreenshots={setScreenshots} diagnosticsPack={diagnosticsPack} attachmentError={attachmentError} auth={authView.auth} authBusy={authView.busy} authUrl={authView.url} authMessage={authView.message} onAuthStart={authView.start} spec={spec} submitter={submitter} attachmentSummary={attachmentSummary} submittedSpec={submittedSpec} onPick={() => void pick()} onToggleDiagnostics={(pressed) => void toggle(pressed)} onClose={onClose} setStep={setStep} onSend={(request) => void send(request)} onEditAgain={editAgain} onCopy={copyContent} onReauth={reauth} />}
      </div>
    </div>
  );
}
