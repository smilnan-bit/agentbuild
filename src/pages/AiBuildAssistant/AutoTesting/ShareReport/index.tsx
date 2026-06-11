import React, { useEffect, useMemo, useState } from 'react';
import { useRouter } from '@ysf/ys-router';
import { useQueryLocationSearch } from '@/utils';
import {
  subscribeStoredShareStore,
  updateSharedReportAnnotation,
} from '@/pages/AiBuildAssistant/services/reportShareStore';

const defaultVerificationKey = (shareId: string) => `ai-build-share-verified-${shareId}`;

function formatDateTime(value: number | string | undefined) {
  if (!value) return '--';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '--';
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `${month}-${day} ${hour}:${minute}`;
}

function formatExpiry(value: number | string | undefined) {
  if (!value) return '--';
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

function getSummaryValue(summary: Record<string, any> | undefined, key: string, fallback = 0) {
  return Number(summary?.[key] ?? fallback) || 0;
}

const ShareReportPage: React.FC = () => {
  const { navigate } = useRouter();
  const query = useQueryLocationSearch() as { shareId?: string };
  const shareId = String(query.shareId || '').trim();
  const [shareStore, setShareStore] = useState(() => ({
    shares: [],
    annotationsByRecordId: {},
  }));
  const [passwordInput, setPasswordInput] = useState('');
  const [verificationError, setVerificationError] = useState('');
  const [verified, setVerified] = useState(() => {
    if (!shareId || typeof window === 'undefined') return false;
    return window.sessionStorage.getItem(defaultVerificationKey(shareId)) === '1';
  });

  useEffect(() => subscribeStoredShareStore(setShareStore), []);

  const share = useMemo(
    () => shareStore.shares.find((item) => item.id === shareId) || null,
    [shareStore.shares, shareId],
  );

  useEffect(() => {
    if (!shareId) return;
    if (typeof window === 'undefined') return;
    if (window.sessionStorage.getItem(defaultVerificationKey(shareId)) === '1') {
      setVerified(true);
    }
  }, [shareId]);

  const isExpired = Boolean(share && Number(share.expiresAt || 0) > 0 && Date.now() > Number(share.expiresAt || 0));
  const results = Array.isArray(share?.report?.results) ? share.report.results : [];

  const handleVerify = () => {
    if (!share) return;
    if (isExpired) {
      setVerificationError('该链接已失效');
      return;
    }
    if (passwordInput.trim() !== String(share.password || '').trim()) {
      setVerificationError('验证码不正确，请重新输入');
      return;
    }
    setVerificationError('');
    setVerified(true);
    if (typeof window !== 'undefined') {
      window.sessionStorage.setItem(defaultVerificationKey(shareId), '1');
    }
  };

  const updateAnnotation = (resultId: string, patch: { markStatus?: string; remark?: string }) => {
    if (!share?.recordId) return;
    updateSharedReportAnnotation(share.recordId, resultId, patch);
  };

  if (!shareId) {
    return (
      <div style={{ minHeight: '100vh', background: '#f5f7fb', padding: 32, color: '#1f2937' }}>
        <div style={{ maxWidth: 880, margin: '0 auto', background: '#fff', borderRadius: 12, padding: 24 }}>
          <div style={{ fontSize: 18, fontWeight: 700, marginBottom: 8 }}>分享链接缺少参数</div>
          <div style={{ color: '#6b7280', lineHeight: 1.7, marginBottom: 18 }}>
            请从工作台重新生成分享报告链接后再访问。
          </div>
          <button className="btn btn-primary" type="button" onClick={() => navigate('/ai-build/auto-testing')}>
            返回工作台
          </button>
        </div>
      </div>
    );
  }

  if (!share) {
    return (
      <div style={{ minHeight: '100vh', background: '#f5f7fb', padding: 32, color: '#1f2937' }}>
        <div style={{ maxWidth: 880, margin: '0 auto', background: '#fff', borderRadius: 12, padding: 24 }}>
          <div style={{ fontSize: 18, fontWeight: 700, marginBottom: 8 }}>未找到对应分享报告</div>
          <div style={{ color: '#6b7280', lineHeight: 1.7, marginBottom: 18 }}>
            该分享链接可能已被删除，或者当前浏览器里还没有保存对应的报告快照。
          </div>
          <button className="btn btn-primary" type="button" onClick={() => navigate('/ai-build/auto-testing')}>
            返回工作台
          </button>
        </div>
      </div>
    );
  }

  if (isExpired) {
    return (
      <div style={{ minHeight: '100vh', background: '#f5f7fb', padding: 32, color: '#1f2937' }}>
        <div style={{ maxWidth: 880, margin: '0 auto', background: '#fff', borderRadius: 12, padding: 24 }}>
          <div style={{ fontSize: 18, fontWeight: 700, marginBottom: 8 }}>该链接已失效</div>
          <div style={{ color: '#6b7280', lineHeight: 1.7, marginBottom: 18 }}>
            该分享报告已超过有效期，请返回工作台重新生成链接。
          </div>
          <button className="btn btn-primary" type="button" onClick={() => navigate('/ai-build/auto-testing')}>
            返回工作台
          </button>
        </div>
      </div>
    );
  }

  if (!verified) {
    return (
      <div
        style={{
          minHeight: '100vh',
          background: 'linear-gradient(180deg, #f8fbff 0%, #eef4ff 100%)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 24,
        }}
      >
        <div
          style={{
            width: '100%',
            maxWidth: 520,
            background: '#fff',
            borderRadius: 16,
            padding: 28,
            boxShadow: '0 18px 40px rgba(15, 23, 42, 0.12)',
          }}
        >
          <div style={{ fontSize: 22, fontWeight: 700, marginBottom: 8 }}>请输入验证码</div>
          <div style={{ color: '#6b7280', lineHeight: 1.7, marginBottom: 20 }}>
            该分享报告受保护，请先输入创建分享时设置的邀请码后再查看内容。
          </div>
          <div style={{ display: 'grid', gap: 10 }}>
            <input
              className="input"
              value={passwordInput}
              onChange={(e) => setPasswordInput(e.target.value)}
              placeholder="请输入验证码"
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleVerify();
              }}
            />
            {verificationError && <div style={{ color: 'var(--danger)', fontSize: 13 }}>{verificationError}</div>}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 6 }}>
              <button className="btn btn-outline" type="button" onClick={() => navigate('/ai-build/auto-testing')}>
                返回工作台
              </button>
              <button className="btn btn-primary" type="button" onClick={handleVerify}>
                确认
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const summary = share.report?.summary || {};
  const recordAnnotations = shareStore.annotationsByRecordId?.[share.recordId] || {};
  const total = getSummaryValue(summary, 'total');
  const accurateTotal = getSummaryValue(summary, 'accurateTotal');
  const totalAccuracy = getSummaryValue(summary, 'totalAccuracy');

  return (
    <div style={{ minHeight: '100vh', background: '#f5f7fb', color: '#1f2937' }}>
      <div
        style={{
          position: 'sticky',
          top: 0,
          zIndex: 10,
          background: 'rgba(255,255,255,0.92)',
          backdropFilter: 'blur(10px)',
          borderBottom: '1px solid #e5e7eb',
        }}
      >
        <div style={{ maxWidth: 1280, margin: '0 auto', padding: '18px 24px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, alignItems: 'flex-start' }}>
            <div>
              <div style={{ fontSize: 24, fontWeight: 700, marginBottom: 8 }}>{share.title}</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, color: '#6b7280', fontSize: 13 }}>
                <span>Agent：{share.agentName}</span>
                <span>生成时间：{formatDateTime(share.createdAt)}</span>
                <span>有效期至：{formatExpiry(share.expiresAt)}</span>
                <span>报告编号：{share.id}</span>
              </div>
            </div>
            <button className="btn btn-outline btn-sm" type="button" onClick={() => navigate('/ai-build/auto-testing')}>
              返回工作台
            </button>
          </div>
        </div>
      </div>

      <div style={{ maxWidth: 1280, margin: '0 auto', padding: 24 }}>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
            gap: 16,
            marginBottom: 20,
          }}
        >
          <div className="card">
            <div className="card-body">
              <div style={{ color: '#6b7280', fontSize: 12, marginBottom: 6 }}>总准确率</div>
              <div style={{ fontSize: 30, fontWeight: 700, color: 'var(--primary)' }}>{totalAccuracy}%</div>
            </div>
          </div>
          <div className="card">
            <div className="card-body">
              <div style={{ color: '#6b7280', fontSize: 12, marginBottom: 6 }}>准确用例</div>
              <div style={{ fontSize: 30, fontWeight: 700 }}>
                {accurateTotal}/{total}
              </div>
            </div>
          </div>
          <div className="card">
            <div className="card-body">
              <div style={{ color: '#6b7280', fontSize: 12, marginBottom: 6 }}>有效期</div>
              <div style={{ fontSize: 18, fontWeight: 700 }}>{formatExpiry(share.expiresAt)}</div>
            </div>
          </div>
        </div>

        <div className="card" style={{ marginBottom: 20 }}>
          <div className="card-body" style={{ lineHeight: 1.8, color: '#374151' }}>
            <div style={{ fontWeight: 700, marginBottom: 10 }}>AI 排障与分析说明</div>
            <div>本报告展示与工作台一致的评测结果、AI 分析结论与客户备注。</div>
            <div>客户可以直接在右侧标注问题状态并填写备注，修改后会立即同步回工作台。</div>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {results.map((result: any) => {
            const note = recordAnnotations[result.id] || {};
            const aiSummary =
              result.analysisResult?.summary ||
              result.troubleshoot?.logs?.[0] ||
              result.troubleshoot?.chain?.[0] ||
              '暂无 AI 分析摘要';
            return (
              <div key={result.id} className="card">
                <div
                  className="card-header"
                  style={{ alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 16, fontWeight: 700 }}>{result.title || 'AI 排障条目'}</span>
                    <span
                      className="tag"
                      style={{
                        background: result.accurate ? 'var(--success-light)' : 'var(--warning-light)',
                        color: result.accurate ? 'var(--success)' : 'var(--warning)',
                        border: `1px solid ${result.accurate ? 'var(--success)' : 'var(--warning)'}`,
                      }}
                    >
                      {result.accurate ? '准确' : '不准确'}
                    </span>
                    {note.markStatus && note.markStatus !== '待确认' && (
                      <span className="tag" style={{ background: '#eff6ff', color: 'var(--primary)' }}>
                        客户标注：{note.markStatus}
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: 12, color: '#6b7280' }}>问题 ID：{result.id}</div>
                </div>

                <div className="card-body">
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'minmax(0, 1fr) 320px',
                      gap: 16,
                      alignItems: 'start',
                    }}
                  >
                    <div style={{ display: 'grid', gap: 16, minWidth: 0 }}>
                      <div
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                          gap: 16,
                        }}
                      >
                        <div>
                          <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 6 }}>用户问题</div>
                          <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.7 }}>
                            {result.turns?.[0]?.userQuestion || '--'}
                          </div>
                        </div>
                        <div>
                          <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 6 }}>Agent 的回复</div>
                          <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.7 }}>
                            {result.turns?.[0]?.agentAnswer || '--'}
                          </div>
                        </div>
                        <div>
                          <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 6 }}>标准答案</div>
                          <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.7 }}>
                            {result.standardAnswer || result.correctAnswer || '--'}
                          </div>
                        </div>
                        <div>
                          <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 6 }}>准确度</div>
                          <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.7 }}>
                            {result.accurate ? '准确' : '不准确'}
                          </div>
                        </div>
                      </div>

                      <div
                        style={{ padding: 14, borderRadius: 10, background: '#f8fbff', border: '1px solid #d9e7ff' }}
                      >
                        <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8 }}>AI 分析</div>
                        <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.7 }}>{aiSummary}</div>
                        {Array.isArray(result.analysisResult?.differences) &&
                          result.analysisResult.differences.length > 0 && (
                            <div style={{ marginTop: 10, display: 'grid', gap: 6 }}>
                              {result.analysisResult.differences.map((item: string) => (
                                <div key={item} style={{ color: '#4b5563', fontSize: 13 }}>
                                  • {item}
                                </div>
                              ))}
                            </div>
                          )}
                        <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid #d9e7ff' }}>
                          <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 6 }}>准确度评估要求</div>
                          <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.7, color: '#374151' }}>
                            {result.accuracyRequirement || '未设置'}
                          </div>
                        </div>
                      </div>
                    </div>

                    <div
                      style={{
                        borderLeft: '1px solid #e5e7eb',
                        paddingLeft: 16,
                        display: 'grid',
                        gap: 14,
                      }}
                    >
                      <div>
                        <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 10 }}>客户标注</div>
                        <select
                          className="select"
                          value={note.markStatus || '待确认'}
                          onChange={(e) =>
                            updateAnnotation(result.id, {
                              markStatus: e.target.value,
                              remark: note.remark || '',
                            })
                          }
                        >
                          <option value="待确认">待确认</option>
                          <option value="问题已确认">问题已确认</option>
                          <option value="需要优化">需要优化</option>
                          <option value="无需处理">无需处理</option>
                        </select>
                      </div>
                      <div>
                        <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 10 }}>问题备注</div>
                        <textarea
                          className="textarea"
                          style={{ minHeight: 180 }}
                          value={note.remark || ''}
                          placeholder="请输入客户反馈、问题备注或补充说明"
                          onChange={(e) =>
                            updateAnnotation(result.id, {
                              markStatus: note.markStatus || '待确认',
                              remark: e.target.value,
                            })
                          }
                        />
                      </div>
                      <div style={{ fontSize: 12, color: '#6b7280', lineHeight: 1.7 }}>
                        客户标注会立即同步回工作台，供后续 AI 分析继续引用。
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};

export default ShareReportPage;
