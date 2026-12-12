/** WebUI 本地开发 mock 样例数据 */
export const MOCK_CONFIG = {
  amagi: {
    timeout: 15000,
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    proxy: {
      switch: false,
      host: '127.0.0.1',
      port: 7890,
      protocol: 'http' as const,
      auth: {
        username: '',
        password: ''
      }
    },
    cookies: {
      bilibili: '',
      douyin: '',
      kuaishou: '',
      xiaohongshu: ''
    },
    APIServer: false,
    APIServerMount: false,
    APIServerPort: 4567
  },
  app: {
    videoTool: true,
    priority: 800,
    removeCache: true,
    renderScale: 100,
    Theme: 3,
    ambientCover: {
      enabled: true,
      blur: 40,
      opacity: 0.45
    },
    RenderWaitTime: 2,
    UpdateNotifyChannels: ['github'],
    EmojiReply: true,
    parseTip: true,
    fakeForward: false,
    errorLogSendTo: ['master'],
    multiPageRender: false,
    multiPageHeight: 12000,
    livePhotoSystem: 'google',
    livePhotoMode: 'video_and_livephoto',
    qrLoginAddrType: 'lan',
    qrLoginExternalAddr: '',
    videoSendMode: 'file',
    usefilelimit: false,
    filelimit: 100,
    compress: false,
    compresstrigger: 80,
    compressvalue: 50,
    usegroupfile: false,
    groupfilevalue: 100,
    imageSendMode: 'url',
    downloadMaxSpeed: 0,
    downloadAutoReduce: false,
    downloadMinSpeed: 100
  },
  douyin: {
    switch: true,
    sendContent: ['info', 'comment', 'video', 'image'],
    commentNum: 10
  },
  bilibili: {
    switch: true,
    sendContent: ['info', 'comment', 'video', 'image'],
    commentNum: 10
  },
  kuaishou: {
    switch: true,
    sendContent: ['info', 'comment', 'video', 'image']
  },
  xiaohongshu: {
    switch: true,
    sendContent: ['info', 'comment', 'video', 'image']
  },
  pushlist: {
    douyin: [],
    bilibili: []
  },
  local: {},
  meta: {
    version: '2.41.0',
    channel: 'dev',
    authKeySet: true
  }
}

export const MOCK_BOTS = [
  { id: '10000', name: '示例机器人', avatar: '', isOnline: true }
]

export const MOCK_BOT_GROUPS = [
  { id: '100001', name: '示例群聊 A', avatar: '' }
]

export const MOCK_SCENARIOS = {
  'save-ok': {
    status: 200,
    body: { ok: true, data: { written: ['amagi.timeout'] } }
  },
  'save-partial': {
    status: 500,
    body: {
      ok: false,
      message: '部分配置文件写入失败',
      written: ['amagi.timeout'],
      failed: [{ path: 'amagi.APIServerPort', reason: '写入 request.yaml 失败' }]
    }
  },
  'save-invalid': {
    status: 400,
    body: {
      ok: false,
      message: '配置校验失败',
      invalid: [{ path: 'amagi.APIServerPort', reason: 'API 服务端口不能小于 1024' }]
    }
  },
  'load-fail': {
    status: 500,
    body: { ok: false, message: '读取配置视图失败' }
  },
  'login-fail': {
    status: 401,
    body: { ok: false, code: 'KKK_LOGIN', message: 'API 服务密钥无效' }
  },
  'session-expired': {
    status: 401,
    body: { ok: false, code: 'KKK_SESSION', message: '会话已失效，请重新登录' }
  },
  'host-401': {
    status: 401,
    body: { error: '未登录' }
  }
} as const
