# 環境固有の操作

## aws CLI
- aws は関数やエイリアスで包まず、`export AWS_PROFILE=... AWS_REGION=...` を設定して直接呼ぶ。PreToolUse hook はコマンドの argv を見て確認・拒否を決めるため、`A(){ aws ... "$@"; }` のように操作が実行時に決まる形は判定できず、読み取りでも毎回確認になる
