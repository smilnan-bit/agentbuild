import React, { useEffect, type FC } from 'react';
import { createRoot } from 'react-dom/client';
import { RecoilRoot, useSetRecoilState } from 'recoil';
import MainLayout from './MainLayout';
import { GlobalConfigState } from './model';
import { getGlobalConfig } from './api';
import './App.less';

const DEFAULT_GLOBAL_CONFIG: basicNS.GlobalConfigType = {
  appNameLimit: 100,
  appDescLimit: 500,
  promptLimit: 5000,
  appLimit: 999,
  appToolLimit: 999,
  toolboxLimit: 999,
  toolboxDescLimit: 500,
  toolboxNameLimit: 100,
  toolboxAppKeyLimit: 128,
  toolboxSecretKeyLimit: 128,
  toolboxHeaderLimit: 20,
  toolboxHeaderKeyLimit: 64,
  toolboxHeaderValueLimit: 256,
  toolboxUrlLimit: 500,
  toolNameLimit: 100,
  toolDescLimit: 500,
  toolLimit: 999,
  toolParamDescLimit: 500,
  toolParamNameLimit: 100,
  toolRequestParamLimit: 100,
  toolResponseParamLimit: 100,
  toolPathLimit: 500,
  workflowLimit: 999,
  thesaurusExpressionGroupMaxCount: 50,
  thesaurusExpressionLimit: 200,
  thirdPartyEnable: 1,
  thirdPartyAppLimit: 999,
  evaluationTaskUploadRowsLimit: 500,
  paramLimit: 100,
  subParamLimit: 30,
  inspectionAppEnable: 1,
  inspectionAppLimit: 999,
  templateTenant: false,
  showTemplateGallery: true,
  templateCategoryList: [],
  viewAllAgentsPermission: 1,
  batchNodeMaxCount: 10,
  agentMemoryPermission: true,
  agentSkillEnabled: true,
  builtinSkillTenant: false,
  subWorkflowNodeMaxCount: 10,
};

const App: FC = () => {
  const setGlobalConfig = useSetRecoilState(GlobalConfigState);
  useEffect(() => {
    setGlobalConfig((pre) => {
      const newConfig = { ...DEFAULT_GLOBAL_CONFIG, ...(pre || {}) };
      window.__GLOBAL_CONFIG__ = newConfig;
      return newConfig;
    });

    getGlobalConfig()
      .then(({ data }) => {
        const dataWithDefault = {
          paramLimit: data?.paramLimit || 100,
          subParamLimit: data?.subParamLimit || 30,
          ...(data || {}),
        };
        setGlobalConfig((pre) => {
          const newConfig = { ...DEFAULT_GLOBAL_CONFIG, ...(pre || {}), ...dataWithDefault };
          window.__GLOBAL_CONFIG__ = newConfig;
          return newConfig;
        });
      })
      .catch(() => {
        // 未登录或接口失败时使用默认配置，保证所有页面可正常访问
        setGlobalConfig((pre) => {
          const fallback = { ...DEFAULT_GLOBAL_CONFIG, ...(pre || {}) };
          window.__GLOBAL_CONFIG__ = fallback;
          return fallback;
        });
      });
  }, [setGlobalConfig]);
  return (
    <div className="AiAgent">
      <MainLayout />
    </div>
  );
};

const container = document.getElementById('root') as Element;
const root = createRoot(container);
root.render(
  <RecoilRoot>
    <App />
  </RecoilRoot>,
);
