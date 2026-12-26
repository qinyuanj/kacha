package feedbackservice

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"strings"
)

type metadata struct {
	version   string
	build     string
	os        string
	boardName string
	submitter string
}

type giteaUser struct {
	ID       int64  `json:"id"`
	Login    string `json:"login"`
	FullName string `json:"full_name"`
}

func (u giteaUser) displayName() string {
	if name := strings.Join(strings.Fields(u.FullName), " "); name != "" {
		return name
	}
	return strings.Join(strings.Fields(u.Login), " ")
}

func (u giteaUser) submitterLabel() string {
	return fmt.Sprintf("%s（ID: %d）", u.displayName(), u.ID)
}

func composeBody(body string, m metadata) string {
	var b strings.Builder
	b.WriteString(body)
	b.WriteString("\n\n---\n\n")
	if m.version != "" {
		b.WriteString("- 版本：" + m.version)
		if m.build != "" {
			b.WriteString(" (" + m.build + ")")
		}
		b.WriteString("\n")
	}
	if m.os != "" {
		b.WriteString("- 系统：" + m.os + "\n")
	}
	if m.boardName != "" {
		b.WriteString("- 画板：" + m.boardName + "\n")
	}
	b.WriteString("- 提交者：" + m.submitter + "\n")
	b.WriteString("\n_由 Kacha 直接提交_")
	return b.String()
}

type giteaStatusError struct{ status int }

func (e *giteaStatusError) Error() string { return fmt.Sprintf("Gitea 返回 %d", e.status) }

func outcomeForError(err error) Outcome {
	var statusErr *giteaStatusError
	if errors.As(err, &statusErr) {
		switch statusErr.status {
		case http.StatusUnauthorized, http.StatusForbidden:
			return Outcome{Kind: KindUnauthorized, Message: MessageUnauthorized}
		case http.StatusBadRequest, http.StatusUnprocessableEntity:
			return Outcome{Kind: KindInvalid, Message: MessageInvalid}
		case http.StatusRequestEntityTooLarge:
			return Outcome{Kind: KindTooLarge, Message: MessageTooLarge}
		default:
			return Outcome{Kind: KindRejected, Message: MessageRejected}
		}
	}
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		return Outcome{Kind: KindUnreachable, Message: MessageUnreachable}
	}
	return Outcome{Kind: KindRejected, Message: MessageRejected}
}

type createdIssue struct {
	Number  int    `json:"number"`
	HTMLURL string `json:"html_url"`
}

func (s *Service) apiURL(path string) string {
	return strings.TrimRight(s.cfg.GiteaBase, "/") + "/api/v1" + path
}

func (s *Service) issuesPath() string {
	return "/repos/" + s.cfg.OwnerRepo + "/issues"
}

func (s *Service) doJSON(method, path, token string, in any, out any) error {
	var body io.Reader
	if in != nil {
		raw, _ := json.Marshal(in)
		body = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, s.apiURL(path), body)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "token "+token)
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return fmt.Errorf("请求 Gitea 失败：%w", err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return &giteaStatusError{status: resp.StatusCode}
	}
	if out != nil {
		if err := json.Unmarshal(data, out); err != nil {
			return fmt.Errorf("解析 Gitea 响应失败：%w", err)
		}
	}
	return nil
}

func (s *Service) createIssue(title, body, category, token string) (createdIssue, error) {
	opt := map[string]any{"title": title, "body": body}
	if ids := s.labelIDs(category, token); len(ids) > 0 {
		opt["labels"] = ids
	}
	var out createdIssue
	err := s.doJSON(http.MethodPost, s.issuesPath(), token, opt, &out)
	return out, err
}

func (s *Service) patchIssue(number int, body, token string) error {
	return s.doJSON(http.MethodPatch, fmt.Sprintf("%s/%d", s.issuesPath(), number), token, map[string]string{"body": body}, nil)
}

func (s *Service) labelIDs(category, token string) []int64 {
	var rows []struct {
		ID   int64  `json:"id"`
		Name string `json:"name"`
	}
	if err := s.doJSON(http.MethodGet, fmt.Sprintf("/repos/%s/labels?limit=50", s.cfg.OwnerRepo), token, nil, &rows); err != nil {
		return nil
	}
	byName := map[string]int64{}
	for _, row := range rows {
		byName[row.Name] = row.ID
	}
	var ids []int64
	for _, name := range []string{"type/" + category, "source/app"} {
		if id := byName[name]; id != 0 {
			ids = append(ids, id)
		}
	}
	return ids
}

func (s *Service) fetchUser(token string) (giteaUser, error) {
	var out giteaUser
	if err := s.doJSON(http.MethodGet, "/user", token, nil, &out); err != nil {
		return giteaUser{}, err
	}
	if out.ID <= 0 || out.displayName() == "" {
		return giteaUser{}, errors.New("Gitea 用户信息缺少 ID 或名称")
	}
	return out, nil
}

func (s *Service) uploadAsset(number int, attachment Attachment, token string) (string, error) {
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	header := make(textproto.MIMEHeader)
	header.Set("Content-Disposition", fmt.Sprintf("form-data; name=%q; filename=%q", "attachment", attachment.Name))
	header.Set("Content-Type", attachment.ContentType)
	part, err := writer.CreatePart(header)
	if err != nil {
		return "", err
	}
	if _, err := part.Write(attachment.Data); err != nil {
		return "", err
	}
	if err := writer.Close(); err != nil {
		return "", err
	}

	address := s.apiURL(fmt.Sprintf("%s/%d/assets", s.issuesPath(), number)) + "?name=" + url.QueryEscape(attachment.Name)
	req, err := http.NewRequest(http.MethodPost, address, &buf)
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "token "+token)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	resp, err := s.client.Do(req)
	if err != nil {
		return "", fmt.Errorf("上传附件失败：%w", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", &giteaStatusError{status: resp.StatusCode}
	}
	var out struct {
		BrowserDownloadURL string `json:"browser_download_url"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return "", fmt.Errorf("解析 Gitea 附件响应失败：%w", err)
	}
	return out.BrowserDownloadURL, nil
}
