package internal

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	expectedAndroidPackageName    = "work.tbruce.agymobile"
	updatesSubdir                 = "updates"
	updateLatestRoute             = "/api/app-update/latest"
	updateAPKRoute                = "/api/app-update/apk"
	githubUpdateUserAgent         = "agy-mobile-connect-android"
	githubAPIVersionHeader        = "2022-11-28"
	githubLatestManifestAssetName = "latest.json"

	maxUpdateManifestBytes    = 64 * 1024         // 64 KiB (desktop bridge manifest)
	maxSignedEnvelopeBytes    = 256 * 1024        // 256 KiB (GitHub Releases latest.json)
	maxGitHubReleaseJSONBytes = 1024 * 1024       // 1 MiB (GitHub Releases API JSON)
	maxUpdateAPKBytes         = 512 * 1024 * 1024 // 512 MiB
	maxGitHubURLLength        = 8192
	updateCheckTimeout        = 20 * time.Second
	updateDownloadTimeout     = 15 * time.Minute

	UpdatePhaseIdle        = "idle"
	UpdatePhaseDownloading = "downloading"
	UpdatePhaseVerifying   = "verifying"
	UpdatePhaseReady       = "ready"
	UpdatePhaseCancelled   = "cancelled"
	UpdatePhaseError       = "error"
)

// Release verification & source defaults.
// These can be overridden at build time via:
//
//	-ldflags "-X work.tbruce.agymobile/go-tsnet/internal.DefaultUpdateEd25519PublicKeyHex=..."
//
// or per-Engine in unit tests.
var (
	DefaultGitHubLatestReleaseURL    = "https://api.github.com/repos/teleJa/agy-mobile-bridge/releases/latest"
	DefaultUpdateEd25519PublicKeyHex = "ea3ff38d98c9b76c11da1090f04a1144e01f25a40fb8cc3d4e2c47a30a505105"
	DefaultPinnedSigningCertSha256   = "c8005bfdd3d1d9a27748cfc4c136006d0ab315fcb23ed23c0a855a5cd1588fe4"

	sha256HexRe     = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)
	updateAPKFileRe = regexp.MustCompile(`^agy-mobile-([0-9]+)\.apk$`)
)

// UpdateManifest matches the frozen Desktop Bridge + GitHub Releases + Android AppUpdateManifest schema.
type UpdateManifest struct {
	SchemaVersion int    `json:"schemaVersion"`
	PackageName   string `json:"packageName"`
	VersionCode   int    `json:"versionCode"`
	VersionName   string `json:"versionName"`
	MinSdk        int    `json:"minSdk"`
	ABI           string `json:"abi"`
	SizeBytes     int64  `json:"sizeBytes"`
	Sha256        string `json:"sha256"`
	CertSha256    string `json:"certSha256"`
	PublishedAt   string `json:"publishedAt"`
	Notes         string `json:"notes"`
	ApkFile       string `json:"apkFile"`
}

// SignedUpdateEnvelope matches the Ed25519 signed latest.json published to GitHub Releases.
type SignedUpdateEnvelope struct {
	SchemaVersion int    `json:"schemaVersion"`
	Algorithm     string `json:"algorithm"`
	Manifest      string `json:"manifest"`
	Signature     string `json:"signature"`
}

// UpdateCheckResult matches the frozen Kotlin UpdateCheckResult JSON contract.
type UpdateCheckResult struct {
	Available             bool            `json:"available"`
	UpdateAvailable       bool            `json:"updateAvailable"`
	CurrentVersionCode    int             `json:"currentVersionCode"`
	AlreadyDownloadedPath string          `json:"alreadyDownloadedPath"`
	Manifest              *UpdateManifest `json:"manifest,omitempty"`
}

// UpdateProgress matches the frozen Kotlin UpdateProgress JSON contract.
type UpdateProgress struct {
	Phase             string `json:"phase"`
	TargetVersionCode int    `json:"targetVersionCode"`
	TargetVersionName string `json:"targetVersionName"`
	ReceivedBytes     int64  `json:"receivedBytes"`
	TotalBytes        int64  `json:"totalBytes"`
	Percent           int    `json:"percent"`
	ApkPath           string `json:"apkPath"`
	Sha256            string `json:"sha256"`
	Error             string `json:"error"`
}

type updateSourceKind int

const (
	updateSourceGitHub updateSourceKind = iota
	updateSourceDesktop
)

type updateSource struct {
	kind updateSourceKind
	url  string
}

type githubRelease struct {
	ID         int64                `json:"id"`
	TagName    string               `json:"tag_name"`
	Draft      bool                 `json:"draft"`
	Prerelease bool                 `json:"prerelease"`
	Body       string               `json:"body"`
	Assets     []githubReleaseAsset `json:"assets"`
}

type githubReleaseAsset struct {
	ID                 int64  `json:"id"`
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
	URL                string `json:"url"`
	Size               int64  `json:"size"`
	State              string `json:"state"`
}

type verifiedGitHubAsset struct {
	releaseURL  string
	releaseID   int64
	tagName     string
	versionCode int
	versionName string
	sha256      string
	sizeBytes   int64
	assetName   string
	downloadURL string
}

// CheckUpdate checks for an app update.
//
// Routing:
//   - Primary default (GitHub Releases over direct HTTPS + Ed25519 signature verification):
//     when targetOrigin is "", "github" (case-insensitive), or starts with "https://api.github.com/".
//     Works without tsnet login or a paired desktop.
//   - Optional fallback (Desktop Bridge over embedded tsnet):
//     when targetOrigin is an explicit https://<host>.ts.net[:port] origin.
func (e *Engine) CheckUpdate(targetOrigin string, currentVersionCode, deviceSdk int) (UpdateCheckResult, error) {
	source, err := e.resolveUpdateSource(targetOrigin)
	if err != nil {
		return UpdateCheckResult{}, err
	}
	if currentVersionCode < 0 || deviceSdk <= 0 {
		return UpdateCheckResult{}, newEngineError("INVALID_ARGS", "版本号或系统 SDK 参数无效")
	}

	if source.kind == updateSourceGitHub {
		return e.checkUpdateGitHub(source.url, currentVersionCode, deviceSdk)
	}
	return e.checkUpdateDesktop(source.url, currentVersionCode, deviceSdk)
}

func (e *Engine) checkUpdateGitHub(releaseURL string, currentVersionCode, deviceSdk int) (UpdateCheckResult, error) {
	client, closeTransport, filesDir, logger := e.buildGitHubUpdaterClient(updateCheckTimeout)
	if closeTransport != nil {
		defer closeTransport()
	}

	if filesDir != "" && currentVersionCode > 0 && !e.isUpdateDownloadActive() {
		_ = cleanupUpdatesDir(filesDir, currentVersionCode+1)
	}

	ctx, cancel := context.WithTimeout(context.Background(), updateCheckTimeout)
	defer cancel()

	manifest, asset, found, err := e.fetchAndVerifyGitHubRelease(ctx, client, releaseURL, logger)
	if err != nil {
		return UpdateCheckResult{}, err
	}
	if !found || manifest == nil || asset == nil {
		return UpdateCheckResult{
			Available:             false,
			UpdateAvailable:       false,
			CurrentVersionCode:    currentVersionCode,
			AlreadyDownloadedPath: "",
		}, nil
	}

	e.updateMu.Lock()
	manifestCopy := *manifest
	assetCopy := *asset
	e.lastCheckedManifest = &manifestCopy
	e.cachedGitHubAsset = &assetCopy
	e.updateMu.Unlock()

	updateAvailable := manifest.VersionCode > currentVersionCode && manifest.MinSdk <= deviceSdk
	alreadyDownloadedPath := detectCachedAPK(filesDir, manifest, updateAvailable)

	if logger != nil {
		logger.Printf("github update check url=%s release_id=%d tag=%s latest=%s(vc=%d) current=%d sdk=%d available=%t cached=%t",
			releaseURL, asset.releaseID, asset.tagName, manifest.VersionName, manifest.VersionCode,
			currentVersionCode, deviceSdk, updateAvailable, alreadyDownloadedPath != "")
	}

	outManifest := *manifest
	return UpdateCheckResult{
		Available:             true,
		UpdateAvailable:       updateAvailable,
		CurrentVersionCode:    currentVersionCode,
		AlreadyDownloadedPath: alreadyDownloadedPath,
		Manifest:              &outManifest,
	}, nil
}

func (e *Engine) checkUpdateDesktop(targetOrigin string, currentVersionCode, deviceSdk int) (UpdateCheckResult, error) {
	client, closeTransport, filesDir, logger, err := e.buildDesktopUpdaterClient(updateCheckTimeout)
	if err != nil {
		return UpdateCheckResult{}, err
	}
	if closeTransport != nil {
		defer closeTransport()
	}

	// Best-effort cleanup of stale .part files and APKs <= currentVersionCode
	// (only when no download is currently active so we never disturb an in-flight .part).
	if filesDir != "" && currentVersionCode > 0 && !e.isUpdateDownloadActive() {
		_ = cleanupUpdatesDir(filesDir, currentVersionCode+1)
	}

	ctx, cancel := context.WithTimeout(context.Background(), updateCheckTimeout)
	defer cancel()

	endpoint := targetOrigin + updateLatestRoute
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return UpdateCheckResult{}, newEngineError("UPDATE_CHECK_FAILED", fmt.Sprintf("构造更新检查请求失败：%v", err))
	}
	req.Header.Set("Accept", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		if logger != nil {
			logger.Printf("update check failed target=%s: %v", targetOrigin, err)
		}
		return UpdateCheckResult{}, newEngineError("UPDATE_CHECK_FAILED", fmt.Sprintf("检查更新失败：%v", err))
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxUpdateManifestBytes+1))
	if err != nil {
		return UpdateCheckResult{}, newEngineError("UPDATE_CHECK_FAILED", fmt.Sprintf("读取更新清单失败：%v", err))
	}
	if len(body) > maxUpdateManifestBytes {
		return UpdateCheckResult{}, newEngineError("INVALID_MANIFEST", "更新清单响应超过大小限制")
	}

	if resp.StatusCode != http.StatusOK {
		msg := extractServerErrorMessage(body)
		if msg != "" {
			return UpdateCheckResult{}, newEngineError("UPDATE_CHECK_FAILED", fmt.Sprintf("检查更新失败（HTTP %d）：%s", resp.StatusCode, msg))
		}
		return UpdateCheckResult{}, newEngineError("UPDATE_CHECK_FAILED", fmt.Sprintf("更新服务返回 HTTP %d", resp.StatusCode))
	}

	var envelope struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
		Code  string `json:"code"`
		Data  struct {
			Available    bool            `json:"available"`
			Manifest     *UpdateManifest `json:"manifest"`
			DownloadPath string          `json:"downloadPath"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return UpdateCheckResult{}, newEngineError("INVALID_MANIFEST", fmt.Sprintf("更新清单 JSON 格式无效：%v", err))
	}
	if !envelope.OK {
		msg := strings.TrimSpace(envelope.Error)
		if msg == "" {
			msg = "桌面端返回更新检查错误"
		}
		return UpdateCheckResult{}, newEngineError("UPDATE_CHECK_FAILED", msg)
	}

	if !envelope.Data.Available || envelope.Data.Manifest == nil {
		return UpdateCheckResult{
			Available:             false,
			UpdateAvailable:       false,
			CurrentVersionCode:    currentVersionCode,
			AlreadyDownloadedPath: "",
		}, nil
	}

	manifest := *envelope.Data.Manifest
	if err := validateUpdateManifest(&manifest); err != nil {
		return UpdateCheckResult{}, newEngineError("INVALID_MANIFEST", err.Error())
	}

	e.updateMu.Lock()
	manifestCopy := manifest
	e.lastCheckedManifest = &manifestCopy
	e.updateMu.Unlock()

	updateAvailable := manifest.VersionCode > currentVersionCode && manifest.MinSdk <= deviceSdk
	alreadyDownloadedPath := detectCachedAPK(filesDir, &manifest, updateAvailable)

	if logger != nil {
		logger.Printf("update check target=%s latest=%s(vc=%d) current=%d sdk=%d available=%t cached=%t",
			targetOrigin, manifest.VersionName, manifest.VersionCode,
			currentVersionCode, deviceSdk, updateAvailable, alreadyDownloadedPath != "")
	}

	outManifest := manifest
	return UpdateCheckResult{
		Available:             true,
		UpdateAvailable:       updateAvailable,
		CurrentVersionCode:    currentVersionCode,
		AlreadyDownloadedPath: alreadyDownloadedPath,
		Manifest:              &outManifest,
	}, nil
}

// StartDownloadUpdate cancels any prior in-flight download and asynchronously
// streams the verified APK into <filesDir>/updates/, verifying exact size and
// SHA-256 before atomically moving it into place.
//
// For GitHub Releases sources ("", "github", or "https://api.github.com/..."),
// downloads directly over HTTPS without requiring tsnet, using either the
// in-memory Ed25519-verified asset URL or re-fetching and re-verifying
// latest.json if not cached.
func (e *Engine) StartDownloadUpdate(targetOrigin string, expectedVersionCode int, expectedSha256 string, expectedSize int64) (UpdateProgress, error) {
	source, err := e.resolveUpdateSource(targetOrigin)
	if err != nil {
		return UpdateProgress{}, err
	}
	if expectedVersionCode <= 0 {
		return UpdateProgress{}, newEngineError("INVALID_ARGS", "目标版本号无效")
	}
	normalizedSha := strings.ToLower(strings.TrimSpace(expectedSha256))
	if !isValidSHA256Hex(normalizedSha) {
		return UpdateProgress{}, newEngineError("INVALID_ARGS", "期望的 SHA-256 校验值格式无效")
	}
	if expectedSize <= 0 || expectedSize > maxUpdateAPKBytes {
		return UpdateProgress{}, newEngineError("INVALID_ARGS", "期望的安装包大小超出允许范围")
	}

	var (
		client         *http.Client
		closeTransport func()
		filesDir       string
		logger         *log.Logger
	)
	if source.kind == updateSourceGitHub {
		client, closeTransport, filesDir, logger = e.buildGitHubUpdaterClient(updateDownloadTimeout)
	} else {
		client, closeTransport, filesDir, logger, err = e.buildDesktopUpdaterClient(updateDownloadTimeout)
		if err != nil {
			return UpdateProgress{}, err
		}
	}

	if filesDir == "" {
		if closeTransport != nil {
			closeTransport()
		}
		return UpdateProgress{}, newEngineError("STORAGE_ERROR", "应用私有目录尚未初始化，请先启动引擎")
	}

	// Cancel and wait for any previous in-flight download to exit before touching
	// the updates directory or creating the next .part file.
	e.cancelAndWaitActiveUpdate()

	updatesDir := filepath.Join(filesDir, updatesSubdir)
	if err := os.MkdirAll(updatesDir, 0o700); err != nil {
		if closeTransport != nil {
			closeTransport()
		}
		return UpdateProgress{}, newEngineError("STORAGE_ERROR", fmt.Sprintf("创建更新目录失败：%v", err))
	}
	_ = cleanupUpdatesDir(filesDir, expectedVersionCode)

	ctx, cancel := context.WithTimeout(context.Background(), updateDownloadTimeout)
	done := make(chan struct{})

	e.updateMu.Lock()
	e.updateGen++
	gen := e.updateGen
	versionName := ""
	cachedDownloadURL := ""
	if source.kind == updateSourceGitHub &&
		e.cachedGitHubAsset != nil &&
		e.cachedGitHubAsset.releaseURL == source.url &&
		e.cachedGitHubAsset.versionCode == expectedVersionCode &&
		strings.EqualFold(e.cachedGitHubAsset.sha256, normalizedSha) &&
		e.cachedGitHubAsset.sizeBytes == expectedSize &&
		e.cachedGitHubAsset.downloadURL != "" {
		cachedDownloadURL = e.cachedGitHubAsset.downloadURL
		versionName = e.cachedGitHubAsset.versionName
	}
	if versionName == "" && e.lastCheckedManifest != nil && e.lastCheckedManifest.VersionCode == expectedVersionCode {
		versionName = e.lastCheckedManifest.VersionName
	}
	e.updateCancel = cancel
	e.updateDone = done
	e.updateProg = UpdateProgress{
		Phase:             UpdatePhaseDownloading,
		TargetVersionCode: expectedVersionCode,
		TargetVersionName: versionName,
		ReceivedBytes:     0,
		TotalBytes:        expectedSize,
		Percent:           0,
		ApkPath:           "",
		Sha256:            normalizedSha,
		Error:             "",
	}
	initial := e.updateProg
	e.updateMu.Unlock()

	if logger != nil {
		logger.Printf("update download started source=%s vc=%d size=%d cached_url=%t",
			source.url, expectedVersionCode, expectedSize, cachedDownloadURL != "")
	}

	go e.runUpdateDownload(
		ctx, cancel, closeTransport, gen, done,
		source, cachedDownloadURL, updatesDir, expectedVersionCode, normalizedSha, expectedSize,
		client, logger,
	)

	return initial, nil
}

// GetUpdateProgress returns a thread-safe snapshot of the current update download state.
func (e *Engine) GetUpdateProgress() UpdateProgress {
	e.updateMu.Lock()
	defer e.updateMu.Unlock()
	if e.updateProg.Phase == "" {
		e.updateProg.Phase = UpdatePhaseIdle
	}
	return e.updateProg
}

// CancelUpdate cancels any in-flight APK download, waits for cleanup of its
// temporary .part file, and returns the updated progress snapshot.
func (e *Engine) CancelUpdate() UpdateProgress {
	e.updateMu.Lock()
	cancel := e.updateCancel
	done := e.updateDone
	wasActive := e.updateProg.Phase == UpdatePhaseDownloading || e.updateProg.Phase == UpdatePhaseVerifying
	e.updateMu.Unlock()

	if cancel != nil {
		cancel()
	}
	if done != nil {
		select {
		case <-done:
		case <-time.After(3 * time.Second):
		}
	}

	e.updateMu.Lock()
	defer e.updateMu.Unlock()
	if wasActive && e.updateProg.Phase != UpdatePhaseReady && e.updateProg.Phase != UpdatePhaseError {
		e.updateProg.Phase = UpdatePhaseCancelled
		e.updateProg.Error = ""
	}
	if e.updateProg.Phase == "" {
		e.updateProg.Phase = UpdatePhaseIdle
	}
	return e.updateProg
}

func (e *Engine) isUpdateDownloadActive() bool {
	e.updateMu.Lock()
	defer e.updateMu.Unlock()
	return e.updateProg.Phase == UpdatePhaseDownloading || e.updateProg.Phase == UpdatePhaseVerifying
}

func (e *Engine) cancelAndWaitActiveUpdate() {
	e.updateMu.Lock()
	cancel := e.updateCancel
	done := e.updateDone
	e.updateMu.Unlock()

	if cancel != nil {
		cancel()
	}
	if done != nil {
		select {
		case <-done:
		case <-time.After(3 * time.Second):
		}
	}
}

func (e *Engine) runUpdateDownload(
	ctx context.Context,
	cancel context.CancelFunc,
	closeTransport func(),
	gen uint64,
	done chan struct{},
	source updateSource,
	cachedDownloadURL string,
	updatesDir string,
	expectedVersionCode int,
	expectedSha256 string,
	expectedSize int64,
	client *http.Client,
	logger *log.Logger,
) {
	defer close(done)
	defer cancel()
	if closeTransport != nil {
		defer closeTransport()
	}

	partPath := filepath.Join(updatesDir, fmt.Sprintf("download-%d.part", expectedVersionCode))
	finalPath := filepath.Join(updatesDir, fmt.Sprintf("agy-mobile-%d.apk", expectedVersionCode))
	renamed := false
	defer func() {
		if !renamed {
			_ = os.Remove(partPath)
		}
	}()

	setError := func(msg string) {
		if logger != nil {
			logger.Printf("update download error vc=%d: %s", expectedVersionCode, msg)
		}
		e.updateMu.Lock()
		if e.updateGen == gen {
			e.updateProg.Phase = UpdatePhaseError
			e.updateProg.Error = msg
			e.updateProg.ApkPath = ""
		}
		e.updateMu.Unlock()
	}
	setCancelled := func() {
		if logger != nil {
			logger.Printf("update download cancelled vc=%d", expectedVersionCode)
		}
		e.updateMu.Lock()
		if e.updateGen == gen {
			e.updateProg.Phase = UpdatePhaseCancelled
			e.updateProg.Error = ""
			e.updateProg.ApkPath = ""
		}
		e.updateMu.Unlock()
	}

	downloadURL := ""
	if source.kind == updateSourceGitHub {
		downloadURL = cachedDownloadURL
		if downloadURL == "" {
			metaCtx, metaCancel := context.WithTimeout(ctx, updateCheckTimeout)
			manifest, asset, found, err := e.fetchAndVerifyGitHubRelease(metaCtx, client, source.url, logger)
			metaCancel()
			if errors.Is(ctx.Err(), context.Canceled) {
				setCancelled()
				return
			}
			if err != nil {
				setError(err.Error())
				return
			}
			if !found || manifest == nil || asset == nil {
				setError("GitHub 暂无可下载的已签名更新包")
				return
			}
			if manifest.VersionCode != expectedVersionCode ||
				!strings.EqualFold(manifest.Sha256, expectedSha256) ||
				manifest.SizeBytes != expectedSize {
				setError("GitHub 最新签名清单与请求下载的版本或校验值不一致，请重新检查更新")
				return
			}

			e.updateMu.Lock()
			manifestCopy := *manifest
			assetCopy := *asset
			e.lastCheckedManifest = &manifestCopy
			e.cachedGitHubAsset = &assetCopy
			if e.updateGen == gen && e.updateProg.TargetVersionName == "" {
				e.updateProg.TargetVersionName = manifest.VersionName
			}
			e.updateMu.Unlock()

			downloadURL = asset.downloadURL
		}

		if _, err := validateTrustedGitHubURL(downloadURL); err != nil {
			setError(fmt.Sprintf("拒绝不受信任的 GitHub 下载地址：%v", err))
			return
		}
	} else {
		downloadURL = source.url + updateAPKRoute
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, downloadURL, nil)
	if err != nil {
		setError(fmt.Sprintf("构造下载请求失败：%v", err))
		return
	}
	if source.kind == updateSourceGitHub {
		req.Header.Set("User-Agent", githubUpdateUserAgent)
		req.Header.Set("Accept", "application/octet-stream, application/vnd.android.package-archive")
	} else {
		req.Header.Set("Accept", "application/vnd.android.package-archive, application/octet-stream")
	}

	resp, err := client.Do(req)
	if err != nil {
		if errors.Is(ctx.Err(), context.Canceled) {
			setCancelled()
			return
		}
		setError(fmt.Sprintf("下载更新包失败：%v", err))
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		setError(fmt.Sprintf("下载更新包失败：HTTP %d", resp.StatusCode))
		return
	}
	if resp.ContentLength > maxUpdateAPKBytes {
		setError("更新包超过最大允许大小（512 MB）")
		return
	}
	if resp.ContentLength >= 0 && resp.ContentLength != expectedSize {
		setError(fmt.Sprintf("更新包大小与清单不符（响应 %d 字节，预期 %d 字节）", resp.ContentLength, expectedSize))
		return
	}

	file, err := os.OpenFile(partPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		setError(fmt.Sprintf("创建临时安装包文件失败：%v", err))
		return
	}
	fileClosed := false
	closeFile := func() error {
		if fileClosed {
			return nil
		}
		fileClosed = true
		return file.Close()
	}
	defer func() { _ = closeFile() }()

	hasher := sha256.New()
	pw := &updateProgressWriter{
		onWrite: func(n int64) {
			pct := computeProgressPercent(n, expectedSize)
			e.updateMu.Lock()
			if e.updateGen == gen && e.updateProg.Phase == UpdatePhaseDownloading {
				e.updateProg.ReceivedBytes = n
				e.updateProg.Percent = pct
			}
			e.updateMu.Unlock()
		},
	}

	written, copyErr := io.Copy(
		io.MultiWriter(file, hasher, pw),
		io.LimitReader(resp.Body, maxUpdateAPKBytes+1),
	)
	if errors.Is(ctx.Err(), context.Canceled) {
		_ = closeFile()
		setCancelled()
		return
	}
	if copyErr != nil {
		_ = closeFile()
		setError(fmt.Sprintf("下载更新包中断：%v", copyErr))
		return
	}

	e.updateMu.Lock()
	if e.updateGen == gen {
		e.updateProg.Phase = UpdatePhaseVerifying
		e.updateProg.ReceivedBytes = written
		e.updateProg.Percent = computeProgressPercent(written, expectedSize)
	}
	e.updateMu.Unlock()

	if written <= 0 || written > maxUpdateAPKBytes || written != expectedSize {
		_ = closeFile()
		setError(fmt.Sprintf("更新包大小校验失败（实际 %d 字节，预期 %d 字节）", written, expectedSize))
		return
	}
	gotSha := hex.EncodeToString(hasher.Sum(nil))
	if !strings.EqualFold(gotSha, expectedSha256) {
		_ = closeFile()
		setError("更新包 SHA-256 校验失败，已自动清理临时文件")
		return
	}

	if err := file.Sync(); err != nil {
		_ = closeFile()
		setError(fmt.Sprintf("写入更新包到磁盘失败：%v", err))
		return
	}
	if err := closeFile(); err != nil {
		setError(fmt.Sprintf("关闭更新包文件失败：%v", err))
		return
	}

	if errors.Is(ctx.Err(), context.Canceled) {
		setCancelled()
		return
	}

	if err := os.Rename(partPath, finalPath); err != nil {
		setError(fmt.Sprintf("保存更新包失败：%v", err))
		return
	}
	renamed = true

	if logger != nil {
		logger.Printf("update download ready vc=%d bytes=%d path=%s", expectedVersionCode, written, finalPath)
	}

	e.updateMu.Lock()
	if e.updateGen == gen {
		e.updateProg.Phase = UpdatePhaseReady
		e.updateProg.ReceivedBytes = written
		e.updateProg.TotalBytes = expectedSize
		e.updateProg.Percent = 100
		e.updateProg.ApkPath = finalPath
		e.updateProg.Sha256 = gotSha
		e.updateProg.Error = ""
	}
	e.updateMu.Unlock()
}

func (e *Engine) fetchAndVerifyGitHubRelease(
	ctx context.Context,
	client *http.Client,
	releaseURL string,
	logger *log.Logger,
) (*UpdateManifest, *verifiedGitHubAsset, bool, error) {
	pubKey, pinnedCert, err := e.loadGitHubVerificationKeys()
	if err != nil {
		return nil, nil, false, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, releaseURL, nil)
	if err != nil {
		return nil, nil, false, newEngineError("UPDATE_CHECK_FAILED", fmt.Sprintf("构造 GitHub Releases 请求失败：%v", err))
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", githubUpdateUserAgent)
	req.Header.Set("X-GitHub-Api-Version", githubAPIVersionHeader)

	resp, err := client.Do(req)
	if err != nil {
		if logger != nil {
			logger.Printf("github release check failed url=%s: %v", releaseURL, err)
		}
		return nil, nil, false, newEngineError("UPDATE_CHECK_FAILED", fmt.Sprintf("检查 GitHub 更新失败：%v", err))
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxGitHubReleaseJSONBytes+1))
	if err != nil {
		return nil, nil, false, newEngineError("UPDATE_CHECK_FAILED", fmt.Sprintf("读取 GitHub Release 响应失败：%v", err))
	}
	if len(body) > maxGitHubReleaseJSONBytes {
		return nil, nil, false, newEngineError("INVALID_MANIFEST", "GitHub Release 响应超过大小限制")
	}

	if resp.StatusCode == http.StatusNotFound {
		if logger != nil {
			logger.Printf("github release not found (404) url=%s", releaseURL)
		}
		return nil, nil, false, nil
	}
	if resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusTooManyRequests {
		return nil, nil, false, newEngineError("UPDATE_CHECK_FAILED", fmt.Sprintf("GitHub API 请求频率受限（HTTP %d），请稍后再试", resp.StatusCode))
	}
	if resp.StatusCode != http.StatusOK {
		return nil, nil, false, newEngineError("UPDATE_CHECK_FAILED", fmt.Sprintf("GitHub Releases 返回 HTTP %d", resp.StatusCode))
	}

	var release githubRelease
	if err := json.Unmarshal(body, &release); err != nil {
		return nil, nil, false, newEngineError("INVALID_MANIFEST", fmt.Sprintf("GitHub Release JSON 格式无效：%v", err))
	}
	tagName := strings.TrimSpace(release.TagName)
	if release.Draft || tagName == "" {
		return nil, nil, false, nil
	}

	var latestAsset *githubReleaseAsset
	for i := range release.Assets {
		a := &release.Assets[i]
		if a.Name == githubLatestManifestAssetName {
			if a.State != "" && !strings.EqualFold(a.State, "uploaded") {
				continue
			}
			latestAsset = a
			break
		}
	}
	if latestAsset == nil {
		if logger != nil {
			logger.Printf("github release tag=%s has no %s asset", tagName, githubLatestManifestAssetName)
		}
		return nil, nil, false, nil
	}
	if latestAsset.Size > maxSignedEnvelopeBytes {
		return nil, nil, false, newEngineError("INVALID_MANIFEST", "签名更新清单超过 256 KiB 大小限制")
	}
	if _, err := validateTrustedGitHubURL(latestAsset.BrowserDownloadURL); err != nil {
		return nil, nil, false, newEngineError("INVALID_MANIFEST", fmt.Sprintf("签名清单下载地址不受信任：%v", err))
	}

	envReq, err := http.NewRequestWithContext(ctx, http.MethodGet, latestAsset.BrowserDownloadURL, nil)
	if err != nil {
		return nil, nil, false, newEngineError("UPDATE_CHECK_FAILED", fmt.Sprintf("构造签名清单下载请求失败：%v", err))
	}
	envReq.Header.Set("User-Agent", githubUpdateUserAgent)
	envReq.Header.Set("Accept", "application/json, application/octet-stream")

	envResp, err := client.Do(envReq)
	if err != nil {
		if logger != nil {
			logger.Printf("github latest.json download failed tag=%s: %v", tagName, err)
		}
		return nil, nil, false, newEngineError("UPDATE_CHECK_FAILED", fmt.Sprintf("下载签名更新清单失败：%v", err))
	}
	defer envResp.Body.Close()

	if envResp.StatusCode != http.StatusOK {
		return nil, nil, false, newEngineError("UPDATE_CHECK_FAILED", fmt.Sprintf("下载签名更新清单失败：HTTP %d", envResp.StatusCode))
	}

	envBody, err := io.ReadAll(io.LimitReader(envResp.Body, maxSignedEnvelopeBytes+1))
	if err != nil {
		return nil, nil, false, newEngineError("UPDATE_CHECK_FAILED", fmt.Sprintf("读取签名更新清单失败：%v", err))
	}
	if len(envBody) > maxSignedEnvelopeBytes {
		return nil, nil, false, newEngineError("INVALID_MANIFEST", "签名更新清单响应超过 256 KiB 大小限制")
	}

	manifest, err := verifySignedUpdateEnvelope(envBody, pubKey, tagName, pinnedCert)
	if err != nil {
		return nil, nil, false, err
	}

	var apkAsset *githubReleaseAsset
	for i := range release.Assets {
		a := &release.Assets[i]
		if a.Name == manifest.ApkFile {
			if a.State != "" && !strings.EqualFold(a.State, "uploaded") {
				continue
			}
			apkAsset = a
			break
		}
	}
	if apkAsset == nil {
		return nil, nil, false, newEngineError("INVALID_MANIFEST", fmt.Sprintf("GitHub Release 缺少清单声明的安装包：%s", manifest.ApkFile))
	}
	if apkAsset.Size > 0 && apkAsset.Size != manifest.SizeBytes {
		return nil, nil, false, newEngineError("INVALID_MANIFEST", fmt.Sprintf("GitHub Release 安装包大小与清单不符（%d != %d）", apkAsset.Size, manifest.SizeBytes))
	}
	if _, err := validateTrustedGitHubURL(apkAsset.BrowserDownloadURL); err != nil {
		return nil, nil, false, newEngineError("INVALID_MANIFEST", fmt.Sprintf("安装包下载地址不受信任：%v", err))
	}

	verified := &verifiedGitHubAsset{
		releaseURL:  releaseURL,
		releaseID:   release.ID,
		tagName:     tagName,
		versionCode: manifest.VersionCode,
		versionName: manifest.VersionName,
		sha256:      manifest.Sha256,
		sizeBytes:   manifest.SizeBytes,
		assetName:   apkAsset.Name,
		downloadURL: apkAsset.BrowserDownloadURL,
	}
	return manifest, verified, true, nil
}

func verifySignedUpdateEnvelope(
	envelopeBytes []byte,
	pubKey ed25519.PublicKey,
	releaseTagName string,
	pinnedCertSha256 string,
) (*UpdateManifest, error) {
	var envelope SignedUpdateEnvelope
	if err := json.Unmarshal(envelopeBytes, &envelope); err != nil {
		return nil, newEngineError("INVALID_MANIFEST", fmt.Sprintf("签名清单封装 JSON 无效：%v", err))
	}
	if envelope.SchemaVersion != 1 {
		return nil, newEngineError("INVALID_MANIFEST", fmt.Sprintf("不支持的签名清单协议版本：%d", envelope.SchemaVersion))
	}
	if envelope.Algorithm != "ed25519" {
		return nil, newEngineError("INVALID_SIGNATURE", fmt.Sprintf("不支持的签名算法：%q", envelope.Algorithm))
	}

	manifestRaw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(envelope.Manifest))
	if err != nil || len(manifestRaw) == 0 || len(manifestRaw) > maxSignedEnvelopeBytes {
		return nil, newEngineError("INVALID_MANIFEST", "签名清单 Base64 载荷无效")
	}
	sigBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(envelope.Signature))
	if err != nil || len(sigBytes) != ed25519.SignatureSize {
		return nil, newEngineError("INVALID_SIGNATURE", "Ed25519 签名格式或长度无效")
	}

	if !ed25519.Verify(pubKey, manifestRaw, sigBytes) {
		return nil, newEngineError("INVALID_SIGNATURE", "更新清单 Ed25519 签名校验失败，已拒绝此更新")
	}

	var manifest UpdateManifest
	if err := json.Unmarshal(manifestRaw, &manifest); err != nil {
		return nil, newEngineError("INVALID_MANIFEST", fmt.Sprintf("已签名清单 JSON 解析失败：%v", err))
	}
	if manifest.SchemaVersion != 1 {
		return nil, newEngineError("INVALID_MANIFEST", fmt.Sprintf("不支持的清单 schemaVersion：%d", manifest.SchemaVersion))
	}
	if err := validateUpdateManifest(&manifest); err != nil {
		return nil, newEngineError("INVALID_MANIFEST", err.Error())
	}

	manifest.VersionName = strings.TrimSpace(manifest.VersionName)
	if manifest.VersionName == "" {
		return nil, newEngineError("INVALID_MANIFEST", "更新清单缺少 versionName")
	}
	expectedTag := "v" + manifest.VersionName
	if strings.TrimSpace(releaseTagName) != expectedTag {
		return nil, newEngineError("INVALID_MANIFEST", fmt.Sprintf("更新清单版本（%s）与 GitHub Release 标签（%s）不匹配", expectedTag, releaseTagName))
	}

	if pinnedCertSha256 != "" {
		if manifest.CertSha256 == "" || !strings.EqualFold(manifest.CertSha256, pinnedCertSha256) {
			return nil, newEngineError("INVALID_MANIFEST", "更新清单签名证书指纹与内置信任证书不匹配")
		}
	}

	if err := validateSafeAssetFilename(manifest.ApkFile); err != nil {
		return nil, newEngineError("INVALID_MANIFEST", err.Error())
	}

	return &manifest, nil
}

func (e *Engine) resolveUpdateSource(targetOrigin string) (updateSource, error) {
	trimmed := strings.TrimSpace(targetOrigin)

	e.mu.RLock()
	configuredGitHubURL := strings.TrimSpace(e.githubReleaseURL)
	e.mu.RUnlock()

	if trimmed == "" || strings.EqualFold(trimmed, "github") {
		releaseURL := configuredGitHubURL
		if releaseURL == "" {
			releaseURL = strings.TrimSpace(DefaultGitHubLatestReleaseURL)
		}
		validURL, err := validateGitHubAPIReleaseURL(releaseURL)
		if err != nil {
			return updateSource{}, newEngineError("INVALID_TARGET", err.Error())
		}
		return updateSource{kind: updateSourceGitHub, url: validURL}, nil
	}

	if strings.HasPrefix(strings.ToLower(trimmed), "https://api.github.com/") {
		validURL, err := validateGitHubAPIReleaseURL(trimmed)
		if err != nil {
			return updateSource{}, newEngineError("INVALID_TARGET", err.Error())
		}
		return updateSource{kind: updateSourceGitHub, url: validURL}, nil
	}

	parsed, err := ParseQR(trimmed)
	if err != nil {
		return updateSource{}, newEngineError("INVALID_TARGET", err.Error())
	}
	return updateSource{kind: updateSourceDesktop, url: parsed.TargetOrigin}, nil
}

func (e *Engine) loadGitHubVerificationKeys() (ed25519.PublicKey, string, error) {
	e.mu.RLock()
	pubHex := strings.TrimSpace(e.updatePublicKeyHex)
	certHex := strings.TrimSpace(e.pinnedCertSha256)
	e.mu.RUnlock()

	if pubHex == "" {
		pubHex = strings.TrimSpace(DefaultUpdateEd25519PublicKeyHex)
	}
	pubHex = strings.ToLower(pubHex)
	if !isValidSHA256Hex(pubHex) {
		return nil, "", newEngineError("INVALID_SIGNATURE", "内置 Ed25519 更新公钥格式无效")
	}
	rawPub, err := hex.DecodeString(pubHex)
	if err != nil || len(rawPub) != ed25519.PublicKeySize {
		return nil, "", newEngineError("INVALID_SIGNATURE", "内置 Ed25519 更新公钥解码失败")
	}

	if certHex == "" {
		certHex = strings.TrimSpace(DefaultPinnedSigningCertSha256)
	}
	certHex = strings.ToLower(certHex)
	if certHex != "" && !isValidSHA256Hex(certHex) {
		return nil, "", newEngineError("INVALID_MANIFEST", "内置签名证书 SHA-256 指纹配置无效")
	}

	return ed25519.PublicKey(rawPub), certHex, nil
}

func (e *Engine) buildGitHubUpdaterClient(timeout time.Duration) (*http.Client, func(), string, *log.Logger) {
	e.mu.RLock()
	filesDir := e.filesDir
	logger := e.logger
	customClient := e.githubUpdaterHTTPClient
	e.mu.RUnlock()

	if customClient != nil {
		tr := customClient.Transport
		if tr == nil {
			tr = http.DefaultTransport
		}
		client := &http.Client{
			Transport:     tr,
			Timeout:       timeout,
			CheckRedirect: githubUpdaterCheckRedirect,
		}
		return client, nil, filesDir, logger
	}

	dialer := &net.Dialer{
		Timeout:   15 * time.Second,
		KeepAlive: 30 * time.Second,
	}
	tr := &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DialContext:           dialer.DialContext,
		TLSClientConfig:       &tls.Config{MinVersion: tls.VersionTLS12},
		ForceAttemptHTTP2:     true,
		DisableCompression:    true,
		MaxIdleConns:          4,
		IdleConnTimeout:       30 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
	}
	client := &http.Client{
		Transport:     tr,
		Timeout:       timeout,
		CheckRedirect: githubUpdaterCheckRedirect,
	}
	return client, tr.CloseIdleConnections, filesDir, logger
}

func (e *Engine) buildDesktopUpdaterClient(timeout time.Duration) (*http.Client, func(), string, *log.Logger, error) {
	e.mu.RLock()
	dialFn := e.dialFn
	tlsCfg := e.tlsConfig
	filesDir := e.filesDir
	logger := e.logger
	currentState := e.state.State
	customClient := e.updaterHTTPClient
	e.mu.RUnlock()

	if customClient != nil {
		tr := customClient.Transport
		if tr == nil {
			tr = http.DefaultTransport
		}
		client := &http.Client{
			Transport:     tr,
			Timeout:       timeout,
			CheckRedirect: updaterCheckRedirect,
		}
		return client, nil, filesDir, logger, nil
	}

	if dialFn == nil {
		return nil, nil, filesDir, logger, newEngineError("NOT_RUNNING", "内嵌 Tailscale 尚未启动，请先启动并登录 Tailscale")
	}
	if currentState != StateRunning {
		return nil, nil, filesDir, logger, newEngineError("NOT_RUNNING", "内嵌 Tailscale 尚未接入网络，请完成登录后重试")
	}

	if tlsCfg == nil {
		tlsCfg = &tls.Config{MinVersion: tls.VersionTLS12}
	} else {
		tlsCfg = tlsCfg.Clone()
		if tlsCfg.MinVersion == 0 {
			tlsCfg.MinVersion = tls.VersionTLS12
		}
	}

	tr := &http.Transport{
		DialContext:           dialFn,
		TLSClientConfig:       tlsCfg,
		ForceAttemptHTTP2:     false,
		TLSNextProto:          make(map[string]func(authority string, c *tls.Conn) http.RoundTripper),
		DisableCompression:    true,
		ResponseHeaderTimeout: 30 * time.Second,
	}

	client := &http.Client{
		Transport:     tr,
		Timeout:       timeout,
		CheckRedirect: updaterCheckRedirect,
	}
	return client, tr.CloseIdleConnections, filesDir, logger, nil
}

// updaterCheckRedirect prevents HTTPS->HTTP downgrade redirects, credentialed
// redirect URLs, excessive redirect chains, and escapes outside the Tailscale tailnet.
func updaterCheckRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= 10 {
		return fmt.Errorf("更新请求重定向次数过多")
	}
	if !strings.EqualFold(req.URL.Scheme, "https") {
		return fmt.Errorf("拒绝更新请求的非 HTTPS 降级重定向（%s）", req.URL.Scheme)
	}
	if req.URL.User != nil {
		return fmt.Errorf("拒绝携带凭据的更新重定向")
	}
	if _, err := validateTailnetHostPort(req.URL.Host); err != nil {
		return fmt.Errorf("拒绝跳转至非 Tailscale 主机的更新重定向：%w", err)
	}
	return nil
}

// githubUpdaterCheckRedirect prevents HTTPS->HTTP downgrade redirects, credentialed
// redirect URLs, excessive redirect chains, and redirects to non-GitHub hosts.
func githubUpdaterCheckRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= 10 {
		return fmt.Errorf("GitHub 更新请求重定向次数过多")
	}
	if _, err := validateTrustedGitHubURL(req.URL.String()); err != nil {
		return fmt.Errorf("拒绝不受信任的 GitHub 更新重定向：%w", err)
	}
	return nil
}

func validateGitHubAPIReleaseURL(rawURL string) (string, error) {
	u, err := validateTrustedGitHubURL(rawURL)
	if err != nil {
		return "", err
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host != "api.github.com" {
		return "", fmt.Errorf("GitHub Releases API 地址主机必须为 api.github.com（收到 %q）", host)
	}
	if u.Path == "" || u.Path == "/" {
		return "", fmt.Errorf("GitHub Releases API 地址缺少路径")
	}
	return u.String(), nil
}

func validateTrustedGitHubURL(rawURL string) (*url.URL, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return nil, fmt.Errorf("GitHub 更新地址不能为空")
	}
	if len(trimmed) > maxGitHubURLLength {
		return nil, fmt.Errorf("GitHub 更新地址过长")
	}
	if strings.ContainsAny(trimmed, "\\ \t\r\n") {
		return nil, fmt.Errorf("GitHub 更新地址包含非法字符")
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return nil, fmt.Errorf("GitHub 更新地址包含控制字符")
		}
	}

	u, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("无法解析 GitHub 更新地址：%w", err)
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return nil, fmt.Errorf("拒绝非 HTTPS 降级连接（%s）", u.Scheme)
	}
	if u.User != nil {
		return nil, fmt.Errorf("拒绝携带凭据的更新地址")
	}
	if port := u.Port(); port != "" && port != "443" {
		return nil, fmt.Errorf("拒绝非标准 HTTPS 端口（%s）", port)
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if !isTrustedGitHubHost(host) {
		return nil, fmt.Errorf("不受信任的 GitHub 主机（%s）", host)
	}
	return u, nil
}

func isTrustedGitHubHost(host string) bool {
	if host == "" || len(host) > 253 {
		return false
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return false
	}
	labels := strings.Split(host, ".")
	for _, label := range labels {
		if !dnsLabelRe.MatchString(label) {
			return false
		}
	}
	if host == "api.github.com" || host == "github.com" {
		return true
	}
	if strings.HasSuffix(host, ".github.com") && len(labels) >= 3 {
		return true
	}
	if strings.HasSuffix(host, ".githubusercontent.com") && len(labels) >= 3 {
		return true
	}
	return false
}

func validateSafeAssetFilename(name string) error {
	if name == "" || strings.TrimSpace(name) != name {
		return fmt.Errorf("更新清单 apkFile 无效")
	}
	if name == "." || name == ".." || strings.Contains(name, "..") || strings.ContainsAny(name, `/\`) {
		return fmt.Errorf("更新清单 apkFile 包含非法路径字符：%q", name)
	}
	for _, r := range name {
		if r < 0x20 || r == 0x7f {
			return fmt.Errorf("更新清单 apkFile 包含控制字符")
		}
	}
	return nil
}

func validateUpdateManifest(m *UpdateManifest) error {
	if m == nil {
		return fmt.Errorf("更新清单为空")
	}
	if m.PackageName != expectedAndroidPackageName {
		return fmt.Errorf("更新清单包名不匹配：%q", m.PackageName)
	}
	if m.VersionCode <= 0 {
		return fmt.Errorf("更新清单版本号无效：%d", m.VersionCode)
	}
	if m.MinSdk <= 0 {
		return fmt.Errorf("更新清单 minSdk 无效：%d", m.MinSdk)
	}
	if m.SizeBytes <= 0 || m.SizeBytes > maxUpdateAPKBytes {
		return fmt.Errorf("更新清单文件大小无效：%d", m.SizeBytes)
	}
	m.Sha256 = strings.ToLower(strings.TrimSpace(m.Sha256))
	if !isValidSHA256Hex(m.Sha256) {
		return fmt.Errorf("更新清单缺少有效的 SHA-256 校验值")
	}
	if trimmedCert := strings.ToLower(strings.TrimSpace(m.CertSha256)); trimmedCert != "" {
		if !isValidSHA256Hex(trimmedCert) {
			return fmt.Errorf("更新清单证书 SHA-256 格式无效")
		}
		m.CertSha256 = trimmedCert
	}
	return nil
}

func detectCachedAPK(filesDir string, manifest *UpdateManifest, updateAvailable bool) string {
	if !updateAvailable || filesDir == "" || manifest == nil {
		return ""
	}
	candidate := updateAPKPath(filesDir, manifest.VersionCode)
	if verifyCachedAPK(candidate, manifest.SizeBytes, manifest.Sha256) {
		return candidate
	}
	// Remove any corrupt/mismatched cached file for the target version.
	if _, statErr := os.Stat(candidate); statErr == nil {
		_ = os.Remove(candidate)
	}
	return ""
}

func isValidSHA256Hex(s string) bool {
	return sha256HexRe.MatchString(s)
}

func updateAPKPath(filesDir string, versionCode int) string {
	return filepath.Join(filesDir, updatesSubdir, fmt.Sprintf("agy-mobile-%d.apk", versionCode))
}

func verifyCachedAPK(path string, expectedSize int64, expectedSha256 string) bool {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() != expectedSize {
		return false
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()

	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, maxUpdateAPKBytes+1))
	if err != nil || n != expectedSize {
		return false
	}
	return strings.EqualFold(hex.EncodeToString(h.Sum(nil)), expectedSha256)
}

// cleanupUpdatesDir removes stale *.part temporary downloads and obsolete
// agy-mobile-<vc>.apk files from <filesDir>/updates/.
//   - When keepMinVersionCode > 0: removes any agy-mobile-<vc>.apk with vc < keepMinVersionCode.
//   - When keepMinVersionCode == 0 (e.g. Engine.Start): keeps only the highest
//     versionCode APK on disk (if any) and deletes all older APKs.
func cleanupUpdatesDir(filesDir string, keepMinVersionCode int) error {
	if strings.TrimSpace(filesDir) == "" {
		return nil
	}
	dir := filepath.Join(filesDir, updatesSubdir)
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}

	type apkEntry struct {
		name string
		vc   int
	}
	var apks []apkEntry
	maxVC := 0

	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if strings.HasSuffix(name, ".part") {
			_ = os.Remove(filepath.Join(dir, name))
			continue
		}
		if matches := updateAPKFileRe.FindStringSubmatch(name); len(matches) == 2 {
			vc, convErr := strconv.Atoi(matches[1])
			if convErr == nil {
				apks = append(apks, apkEntry{name: name, vc: vc})
				if vc > maxVC {
					maxVC = vc
				}
			}
		}
	}

	threshold := keepMinVersionCode
	if threshold <= 0 {
		threshold = maxVC
	}
	for _, apk := range apks {
		if apk.vc < threshold {
			_ = os.Remove(filepath.Join(dir, apk.name))
		}
	}
	return nil
}

func computeProgressPercent(received, total int64) int {
	if total <= 0 || received <= 0 {
		return 0
	}
	if received >= total {
		return 100
	}
	return int((received * 100) / total)
}

func extractServerErrorMessage(body []byte) string {
	var errResp struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(body, &errResp) == nil {
		return strings.TrimSpace(errResp.Error)
	}
	return ""
}

type updateProgressWriter struct {
	written int64
	onWrite func(int64)
}

func (w *updateProgressWriter) Write(p []byte) (int, error) {
	w.written += int64(len(p))
	if w.onWrite != nil {
		w.onWrite(w.written)
	}
	return len(p), nil
}
