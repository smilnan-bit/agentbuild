import React from 'react';
import { SwapOutlined } from '@ant-design/icons';
import '../AiBuildAssistant/ai-build.css';

const SchedulingPlaceholder: React.FC = () => {
  return (
    <div className="ai-build-root scheduling-placeholder">
      <div className="scheduling-placeholder-card">
        <div className="scheduling-placeholder-icon">
          <SwapOutlined />
        </div>
        <div>
          <h3>智能调度</h3>
          <p>该模块内容已下线，仅保留一级菜单入口。</p>
        </div>
      </div>
    </div>
  );
};

export default SchedulingPlaceholder;
