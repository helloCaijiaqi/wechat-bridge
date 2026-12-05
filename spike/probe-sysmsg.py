"""探测：MSG_TYPE_NAMES 全表 + 系统消息（type 10000）在 _map_message 里的 mtype。"""
import wechatauto
from wechatauto import WeChatDB

names = getattr(wechatauto, 'MSG_TYPE_NAMES', None)
if names is None:
    # 模块级不可见则从函数闭包/全局找
    import wechatauto.wxread as _
    names = getattr(_, 'MSG_TYPE_NAMES', None)
print('MSG_TYPE_NAMES:', names)
