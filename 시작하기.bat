@echo off
chcp 65001 > nul
cd /d "%~dp0"
title 종목 분석기
echo 종목 분석기를 시작합니다...
start "" http://localhost:8000
python server.py 8000
pause
