/** @type {import('tailwindcss').Config} */
module.exports = {
  // 这里给出了一份 uni-app /taro 通用示例，具体要根据你自己项目的目录结构进行配置
  // 不在 content 包括的文件内，你编写的 class，是不会生成对应的css工具类的
  content: ['./src/**/*.{html,js,ts,jsx,tsx,vue}'],
  // 其他配置项
  // ...
  corePlugins: {
    // 小程序不需要 preflight，因为这主要是给 h5 的，如果你要同时开发小程序和 h5 端，你应该使用环境变量来控制它
    preflight: false,
  },
  theme: {
    extend: {
      colors: {
        // 使用 CSS Variables 作为主题色（单一数据源）
        primary: {
          DEFAULT: 'var(--primary-color)',
          hover: 'var(--primary-hover)',
        },
        tip: 'var(--tip-color)',
        back: 'var(--bg-color)',
        success: 'var(--success-color)',
        ysf: {
          primary: '#505efa',
          'primary-hover': '#7a8aff',
          'primary-active': '#3941d4',
          success: '#12b864',
          danger: '#fd4747',
          warn: '#ff9b0f',
          main: '#1a1a1a',
          secondary: '#767580',
          third: '#aeadb8',
          disabled: '#bebcc7',
          line: '#dfdfe5',
          'line-light': '#ebebf0',
          bg: '#f2f2f7',
          'bg-hover': '#f2f2f5',
          'bg-active': '#e3e3e6',
          'table-head': '#f7f7fa',
          mask: 'rgba(0, 0, 0, 0.45)',
          selected: 'rgba(80, 94, 250, 0.08)',
        },
      },
      borderRadius: {
        'ysf-s': '4px',
        'ysf-m': '6px',
        'ysf-l': '8px',
        'ysf-xl': '12px',
      },
      boxShadow: {
        'ysf-m': '0 2px 4px 0 rgba(0, 0, 0, 0.06)',
        'ysf-l':
          '0 3px 6px -4px rgba(0, 0, 0, 0.12), 0 6px 16px 0 rgba(0, 0, 0, 0.08), 0 9px 28px 8px rgba(0, 0, 0, 0.05)',
      },
      spacing: {
        'ysf-xs': '4px',
        'ysf-s': '8px',
        'ysf-m': '12px',
        'ysf-l': '16px',
        'ysf-xl': '20px',
        'ysf-xxl': '24px',
      },
    },
  },
};
