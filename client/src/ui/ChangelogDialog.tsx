import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { NOTICE_PREFIX, THANKS_PREFIX, THANKS_SEPARATOR, mergeThanksEntries, parseChangelog, visibleReleases, type ChangelogDocument } from "../core/changelog";
import type { ShellPort } from "../shell/port";
import changelogText from "../../../docs/release/changelog.md?raw";
import { CloseIcon } from "./icons";
import { useOptionalShell } from "./shell";
import { closeOnBackdrop, useModalFocus } from "./useModalFocus";

// 格式错误只让弹窗显示提示，不让整个页面在加载时崩溃；日常验证由守护测试抓。
function loadChangelog(markdown: string): { doc: ChangelogDocument; error: string | null } {
  try {
    return { doc: parseChangelog(markdown), error: null };
  } catch (e) {
    return { doc: { thanks: null, versions: [] }, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 弹窗内 Tab 在关闭按钮、致谢名单与正文之间循环；Esc 与焦点归还由 useModalFocus 统一提供。 */
function handleTabCycle(
  event: KeyboardEvent<HTMLDivElement>,
  close: HTMLButtonElement | null,
  thanks: HTMLParagraphElement | null,
  content: HTMLDivElement | null,
): void {
  if (event.key !== "Tab") return;
  const order: HTMLElement[] = [];
  if (close) order.push(close);
  if (thanks) order.push(thanks);
  if (content) order.push(content);
  if (order.length === 0) return;
  event.preventDefault();
  const current = order.indexOf(document.activeElement as HTMLElement);
  const direction = event.shiftKey ? -1 : 1;
  const start = current === -1 ? (event.shiftKey ? 0 : -1) : current;
  order[(start + direction + order.length) % order.length]?.focus();
}

interface ThanksSource {
  readonly shell: ShellPort | null;
  readonly doc: ChangelogDocument;
}

interface LiveThanks {
  readonly source: ThanksSource;
  readonly names: readonly string[];
}

function rawStaticThanksEntries(staticThanks: string | null): readonly string[] | null {
  if (staticThanks === null) return null;
  const parts = staticThanks.split(THANKS_SEPARATOR);
  return parts.every((part) => part !== "") ? parts : [staticThanks];
}

/** 每次 shell 或 doc 转换都生成新来源身份；渲染时按身份匹配，避免 A→B→A 切回后复活旧结果。 */
function useChangelogThanks(doc: ChangelogDocument): readonly string[] | null {
  const shell = useOptionalShell();
  const source = useMemo<ThanksSource>(() => ({ shell, doc }), [shell, doc]);
  const [live, setLive] = useState<LiveThanks | null>(null);

  useEffect(() => {
    if (!source.shell) return;
    let active = true;
    void source.shell.feedback.contributors()
      .then((names) => { if (active) setLive({ source, names }); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [source]);

  const names = live?.source === source ? live.names : [];
  // 首帧、实时名单为空数组或请求失败（含端口静默回退 []）时直接沿用解析出的 doc.thanks 原文；
  // 纯 mergeThanksEntries 无论实时列表是否为空都按同一规则清理并去重静态项，这里兜住首帧/失败原文展示。
  if (names.length === 0) return rawStaticThanksEntries(doc.thanks);
  return mergeThanksEntries(doc.thanks, names) ?? rawStaticThanksEntries(doc.thanks);
}

export function ChangelogDialog({
  currentVersion,
  onClose,
  markdown = changelogText,
}: {
  currentVersion: string;
  onClose: () => void;
  markdown?: string;
}) {
  const { doc, error } = useMemo(() => loadChangelog(markdown), [markdown]);
  const thanks = useChangelogThanks(doc);
  const contentRef = useRef<HTMLDivElement>(null);
  const thanksRef = useRef<HTMLParagraphElement>(null);
  const currentRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const modalProps = useModalFocus({ onClose, initialFocusRef: closeRef });

  useEffect(() => {
    currentRef.current?.scrollIntoView({ block: "start" });
  }, []);

  return (
    <div className="modal-backdrop" onMouseDown={(e) => closeOnBackdrop(e, onClose)}>
      <div
        {...modalProps}
        className="modal changelog-dialog"
        aria-labelledby="changelog-title"
        onKeyDown={(event) => handleTabCycle(event, closeRef.current, thanksRef.current, contentRef.current)}
      >
        <div className="modal-head">
          <h2 id="changelog-title">更新内容</h2>
          <button ref={closeRef} className="icon-button" aria-label="关闭" onClick={onClose}><CloseIcon /></button>
        </div>
        {thanks && (
          <p ref={thanksRef} className="changelog-thanks" tabIndex={0}>
            <span className="changelog-thanks-prefix">{THANKS_PREFIX}</span>
            <span className="changelog-thanks-list" role="list">
              {thanks.map((entry, index) => (
                <span key={index} className="changelog-thanks-entry" role="listitem">
                  {index > 0 && <span className="changelog-thanks-sep" aria-hidden="true">{THANKS_SEPARATOR}</span>}
                  <bdi className="changelog-thanks-item">{entry}</bdi>
                </span>
              ))}
            </span>
          </p>
        )}
        <div ref={contentRef} className="changelog-releases" tabIndex={0} aria-label="各版本更新说明">
          {error && <div className="notice notice-warn">更新说明暂时显示不了：{error}</div>}
          {!error && doc.versions.length === 0 && <div className="muted">暂无更新说明</div>}
          {/* 当前版本未收录时也要按版本号过滤，不能把尚未发布的说明显示出来。 */}
          {visibleReleases(doc.versions, currentVersion).map((release) => (
            <section key={release.version} ref={release.version === currentVersion ? currentRef : undefined} className="changelog-release">
              <h2>{release.version}{release.version === currentVersion && <span className="muted small">当前版本</span>}</h2>
              {release.groups.map((group) => (
                <div key={group.title} className="changelog-group">
                  <h3>{group.title}</h3>
                  <ul>
                    {group.items.map((item, index) => (
                      <li key={index}>{item.notice && <strong className="changelog-notice">{NOTICE_PREFIX}</strong>}{item.text}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
