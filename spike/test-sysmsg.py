"""验证 _sysmsg_summary：用真实样本（用户报告的入群邀请 XML）+ 变体。"""
import sys
sys.path.insert(0, r"C:\wechat-bridge\driver")
from wxread import WxReader

sample = '''<sysmsg type="sysmsgtemplate">
	<sysmsgtemplate>
		<content_template type="tmpl_type_profile">
			<plain><![CDATA[]]></plain>
			<template><![CDATA["$username$"邀请你和"$names$"加入了群聊]]></template>
			<link_list>
				<link name="username" type="link_profile">
					<memberlist>
						<member>
							<username><![CDATA[wxid_q2r28tywkc0k22]]></username>
							<nickname><![CDATA[sebasi]]></nickname>
						</member>
					</memberlist>
				</link>
				<link name="names" type="link_profile">
					<memberlist>
						<member>
							<username><![CDATA[wxid_hknxc6w5xkml22]]></username>
							<nickname><![CDATA[遛弯大爷]]></nickname>
						</member>
						<member>
							<username><![CDATA[wxid_abc123]]></username>
							<nickname><![CDATA[小明]]></nickname>
						</member>
					</memberlist>
					<separator><![CDATA[、]]></separator>
				</link>
			</link_list>
		</content_template>
	</sysmsgtemplate>
</sysmsg>'''

print(repr(WxReader._sysmsg_summary(sample)))
# 撤回提示型（revokemsg）
revoke = '<sysmsg type="revokemsg"><revokemsg><session>wxid_x</session><msgid>123</msgid><newmsgid>456</newmsgid><replacemsg><![CDATA[你撤回了一条消息]]></replacemsg></revokemsg></sysmsg>'
print(repr(WxReader._sysmsg_summary(revoke)))
# 垃圾输入
print(repr(WxReader._sysmsg_summary('<sysmsg type="weird"><plain><![CDATA[ta Defense hello]]></plain></sysmsg>')))
print(repr(WxReader._sysmsg_summary('garbage-not-xml')))
