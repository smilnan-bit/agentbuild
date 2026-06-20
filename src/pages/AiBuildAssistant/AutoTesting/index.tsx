import React from 'react';
import AutoTesting from '../pages/AutoTesting';
import '../ai-build.css';

const AutoTestingPage: React.FC = () => {
  return (
    <div className="ai-build-root" style={{ height: '100%' }}>
      <AutoTesting />
    </div>
  );
};

export default AutoTestingPage;
